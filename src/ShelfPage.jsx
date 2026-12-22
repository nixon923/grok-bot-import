// R107: AI Picks — compact shelf, clear tags, import to chosen stores (shared
// source + photo edits across stores), per-product photo toggle, size-chart check.
// Photos are inert (no click target) so the AliPrice extension's image search
// works on hover; select with the corner circle or the text under the photo.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { spyCardImageSrc } from './spyImage.js';

const CATEGORY_CHIPS = [
  { key: 'womens_fashion', label: "Women's" },
  { key: 'mens_fashion', label: "Men's" },
  { key: 'home_kitchen', label: 'Home' },
  { key: 'general', label: 'All' },
];

const SEASON_NAME = { winter: 'Winter', summer: 'Summer', evergreen: 'All-season' };

function cap(word) {
  return word ? word[0].toUpperCase() + word.slice(1) : '';
}

function money(amount, currency, symbol = '') {
  const value = Number(amount);
  if (amount === '' || amount == null || !Number.isFinite(value)) return '';
  if (symbol) return `${symbol}${value.toFixed(2)}`;
  const code = currency && /^[A-Z]{3}$/.test(currency) ? currency : 'USD';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol' }).format(value);
  } catch {
    return value.toFixed(2);
  }
}

/** Tags in a fixed order: why it is here, then when it sells, then context. */
export function pickTags(item) {
  const tags = [];
  const t = item.tags || [];
  if (item.best_now) tags.push({ key: 'best', label: `Best #${item.best_now}`, title: 'On the competitor’s best-seller list now' });
  else if (t.includes('BEST SELLER')) tags.push({ key: 'best', label: 'Best seller' });
  if (item.is_new || t.includes('NEW')) tags.push({ key: 'new', label: 'New', title: item.first_seen ? `First seen ${item.first_seen}` : 'Newly added by the competitor' });
  if (t.includes('OUR BEST')) tags.push({ key: 'own', label: 'Our best' });
  if (item.season_fit === 'now') tags.push({ key: 'now', label: SEASON_NAME[item.season] || cap(item.season), title: 'In season now' });
  else if (item.season_fit === 'ahead') tags.push({ key: 'ahead', label: `${SEASON_NAME[item.season] || cap(item.season)} · early`, title: 'Next season — list it early' });
  else if (item.season_fit === 'off') tags.push({ key: 'off', label: 'Off-season', title: `${cap(item.season)} product` });
  if (item.competitor_stores > 1) tags.push({ key: 'spread', label: `${item.competitor_stores} stores`, title: 'Carried by this many competitor stores' });
  if (item.source === 'find') tags.push({ key: 'find', label: '1688' });
  return tags;
}

function Toast({ msg, type, onDone, action }) {
  useEffect(() => {
    const t = setTimeout(onDone, action ? 6000 : 3200);
    return () => clearTimeout(t);
  }, [onDone, action]);
  return (
    <div className={`pk-toast pk-toast--${type}`} role="status">
      <span>{msg}</span>
      {action ? <button type="button" onClick={() => { action.run(); onDone(); }}>{action.label}</button> : null}
    </div>
  );
}

function Switch({ on, onChange, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on ? 'true' : 'false'}
      aria-label={label}
      title={label}
      className={`pk-switch${on ? ' on' : ''}`}
      onClick={(e) => { e.stopPropagation(); onChange(!on); }}
    >
      <i />
    </button>
  );
}

function lensUrl(src) {
  return src && /^https?:\/\//i.test(src) ? `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(src)}` : '';
}

function PickCard({ item, selected, opt, onToggle, onOpt, onOpen, onDismiss, error }) {
  const img = item.source === 'spy' ? spyCardImageSrc({ remote_image_url: item.remote_image_url, image_url: item.image_url }) : item.image_url;
  const tags = pickTags(item);
  const price = money(item.price, item.price_currency);
  const cost = item.cogs != null ? money(item.cogs, item.currency, item.currency_symbol) : '';
  const sale = item.suggested_price != null ? money(item.suggested_price, item.currency, item.currency_symbol) : '';
  const edited = Boolean(opt.cogs || opt.supplier_url || opt.size_chart_text);
  return (
    <article className={`pk-card${selected ? ' on' : ''}${error ? ' failed' : ''}`}>
      <div className="pk-frame">
        {img ? <img src={img} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" /> : <span className="ph" />}
        <button
          type="button"
          className={`pk-check${selected ? ' on' : ''}`}
          aria-pressed={selected}
          aria-label={`${selected ? 'Deselect' : 'Select'} ${item.title}`}
          onClick={(e) => { e.stopPropagation(); onToggle(item.id, e.shiftKey); }}
        >
          {selected ? <svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.5 5l2.5 2.5 4.5-4.5" /></svg> : null}
        </button>
      </div>
      <div
        className="pk-body"
        role="checkbox"
        aria-checked={selected}
        tabIndex={0}
        onClick={(e) => onToggle(item.id, e.shiftKey)}
        onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); onToggle(item.id, e.shiftKey); } }}
      >
        <p className="pk-price">
          {sale ? <strong>{sale}</strong> : price ? <strong>{price}</strong> : null}
          {cost ? <span>cost {cost}</span> : null}
        </p>
        <p className="pk-title">{item.title || '—'}</p>
        {tags.length ? (
          <p className="pk-tags">{tags.map((tag) => <span key={tag.key} className={`pk-tag pk-tag--${tag.key}`} title={tag.title}>{tag.label}</span>)}</p>
        ) : null}
        {item.competitor ? <p className="pk-from" title={item.competitor}>{item.competitor}</p> : null}
        {error ? <p className="pk-err" title={error}>{error}</p> : null}
      </div>
      <div className="pk-actions">
        <label className="pk-gen" title="Generate photos with Kie for this product">
          <span>Photos</span>
          <Switch on={Boolean(opt.generate_images)} onChange={(on) => onOpt(item.id, { generate_images: on })} label="Generate photos" />
        </label>
        <span className="pk-act-spacer" />
        {lensUrl(img) ? <a className="pk-act" href={lensUrl(img)} target="_blank" rel="noreferrer" title="Find suppliers by image (Google Lens)" aria-label="Find suppliers by image">⌕</a> : null}
        {item.product_url ? <a className="pk-act" href={item.product_url} target="_blank" rel="noreferrer" title="Open original" aria-label="Open original">↗</a> : null}
        <button type="button" className={`pk-act${edited ? ' dot' : ''}`} title="Details: cost, supplier, size chart" aria-label="Details" onClick={() => onOpen(item.id)}>⋯</button>
        <button type="button" className="pk-act" title="Dismiss" aria-label="Dismiss" onClick={() => onDismiss(item.id)}>×</button>
      </div>
    </article>
  );
}

function DetailSheet({ item, opt, onOpt, onClose }) {
  const [check, setCheck] = useState(null);
  const [checkErr, setCheckErr] = useState('');
  useEffect(() => {
    setCheck(null);
    setCheckErr('');
    if (!item || item.source !== 'spy') return undefined;
    let live = true;
    api(`/api/shelf/${item.id}/source`).then((data) => { if (live) setCheck(data); }).catch((err) => { if (live) setCheckErr(err.message || 'Could not read the source page.'); });
    return () => { live = false; };
  }, [item]);
  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onClose(); }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  if (!item) return null;
  const img = item.source === 'spy' ? spyCardImageSrc({ remote_image_url: item.remote_image_url, image_url: item.image_url }) : item.image_url;
  const chartMissing = check?.checked && check.size_chart?.needed && !check.size_chart?.found;
  return (
    <div className="pk-sheet-wrap" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="pk-sheet" role="dialog" aria-label="Pick details">
        <header>
          <span className="pk-sheet-from">{item.competitor || (item.source === 'find' ? '1688 find' : '')}</span>
          <button type="button" className="pk-x" aria-label="Close" onClick={onClose}>×</button>
        </header>
        <div className="pk-sheet-img">{img ? <img src={img} alt="" referrerPolicy="no-referrer" /> : <span className="ph" />}</div>
        <h2>{item.title}</h2>
        <p className="pk-tags">{pickTags(item).map((tag) => <span key={tag.key} className={`pk-tag pk-tag--${tag.key}`}>{tag.label}</span>)}</p>
        <p className="pk-sheet-links">
          {item.product_url ? <a href={item.product_url} target="_blank" rel="noreferrer">Original ↗</a> : null}
          {lensUrl(img) ? <a href={lensUrl(img)} target="_blank" rel="noreferrer">Suppliers by image ↗</a> : null}
          {item.title ? <a href={`https://www.aliexpress.com/w/wholesale-${encodeURIComponent(item.title.slice(0, 60).replace(/\s+/g, '-'))}.html`} target="_blank" rel="noreferrer">AliExpress ↗</a> : null}
        </p>

        {item.source === 'spy' ? (
          <dl className="pk-check-list" aria-live="polite">
            {!check && !checkErr ? <div><dt>Source</dt><dd>Checking…</dd></div> : null}
            {checkErr ? <div><dt>Source</dt><dd className="warn">{checkErr}</dd></div> : null}
            {check?.checked ? (
              <>
                <div><dt>Variants</dt><dd>{check.variants}{check.sizes?.length ? ` · ${check.sizes.join(' ')}` : ''}</dd></div>
                <div><dt>Colours</dt><dd className={check.colors && check.color_thumbs < check.colors ? 'warn' : ''}>{check.colors ? `${check.color_thumbs}/${check.colors} with thumbnail` : 'None'}</dd></div>
                <div><dt>Photos</dt><dd>{check.images}</dd></div>
                <div><dt>Size chart</dt><dd className={chartMissing ? 'warn' : 'ok'}>{!check.size_chart?.needed ? 'Not needed' : check.size_chart.found ? `Found · ${check.size_chart.source}` : 'Missing — paste below'}</dd></div>
              </>
            ) : null}
          </dl>
        ) : null}

        <div className="pk-fields">
          <label className="pk-gen">
            <span>Generate photos</span>
            <Switch on={Boolean(opt.generate_images)} onChange={(on) => onOpt(item.id, { generate_images: on })} label="Generate photos" />
          </label>
          <label>
            <span>Supplier cost (USD)</span>
            <input type="text" inputMode="decimal" placeholder="From AliPrice / 1688" value={opt.cogs || ''} onChange={(e) => onOpt(item.id, { cogs: e.target.value })} />
          </label>
          <label>
            <span>Supplier link</span>
            <input type="url" placeholder="1688 / AliExpress URL" value={opt.supplier_url || ''} onChange={(e) => onOpt(item.id, { supplier_url: e.target.value })} />
          </label>
          <label className={chartMissing ? 'need' : ''}>
            <span>Size chart{chartMissing ? ' · missing' : ''}</span>
            <textarea rows={chartMissing ? 5 : 3} placeholder="Paste a size table (text or HTML). It is turned into the cm chart on import." value={opt.size_chart_text || ''} onChange={(e) => onOpt(item.id, { size_chart_text: e.target.value })} />
          </label>
        </div>
      </aside>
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
    <div className="pk-sheet-wrap center" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="pk-settings" role="dialog" aria-label="AI Picks settings">
        <header>
          <span>Shelf settings</span>
          <button type="button" className="pk-x" aria-label="Close" onClick={onClose}>×</button>
        </header>
        <div className="pk-fields">
          <div className="pk-field-row">
            <span>Categories</span>
            <div className="pk-chips">
              {CATEGORY_CHIPS.map((c) => (
                <button key={c.key} type="button" className={`pk-chip${cats.has(c.key) ? ' on' : ''}`} aria-pressed={cats.has(c.key)} onClick={() => toggleCat(c.key)}>{c.label}</button>
              ))}
            </div>
          </div>
          <label><span>Shelf size</span><input type="number" min="1" max="2000" value={limit} onChange={(e) => setLimit(e.target.value)} /></label>
          <label><span>New per day (0 = no limit)</span><input type="number" min="0" max="500" value={dailyNew} onChange={(e) => setDailyNew(e.target.value)} /></label>
          <label><span>Max 1688 finds</span><input type="number" min="0" max="2000" value={findsMax} onChange={(e) => setFindsMax(e.target.value)} /></label>
          <p className="pk-hint">Auto-refill runs only after you clear the shelf. A full shelf is left alone — use Ask for more.</p>
          {err ? <p className="pk-err">{err}</p> : null}
          <button type="button" className="pk-primary" disabled={saving} onClick={handleSave}>{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </div>
  );
}

const SORTS = [['new', 'Newest'], ['top', 'Top']];

function sortItems(list, sort) {
  if (sort !== 'top') return list;
  const score = (i) => (i.best_now ? 1000 - Math.min(i.best_now, 999) : 0) + (i.is_new ? 300 : 0) + (i.competitor_stores > 1 ? 50 * Math.min(i.competitor_stores, 5) : 0)
    + (i.season_fit === 'now' ? 120 : i.season_fit === 'ahead' ? 100 : i.season_fit === 'off' ? -400 : 0);
  return [...list].sort((a, b) => score(b) - score(a) || b.id - a.id);
}

export function ShelfPage() {
  const [stores, setStores] = useState([]);
  const [activeStore, setActiveStore] = useState('');
  const [items, setItems] = useState([]);
  const [meta, setMeta] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);
  const [banner, setBanner] = useState('');
  const [busy, setBusy] = useState(false);
  const [seasonFilter, setSeasonFilter] = useState('auto');
  const [showSettings, setShowSettings] = useState(false);
  const [sourceFilter, setSourceFilter] = useState('all');
  const [sort, setSort] = useState('new');
  const [errors, setErrors] = useState({});
  const [filling, setFilling] = useState('');
  const [opts, setOpts] = useState({}); // { [id]: { generate_images, cogs, supplier_url, size_chart_text } }
  const [dest, setDest] = useState([]); // destination store slugs
  const [detail, setDetail] = useState(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const abortRef = useRef(null);
  const anchorRef = useRef(null);
  const moreRef = useRef(null);

  function load(store, sf = seasonFilter) {
    if (abortRef.current) abortRef.current.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError('');
    api(`/api/shelf?store=${encodeURIComponent(store)}&season=${sf}`, { signal: ctrl.signal })
      .then((data) => {
        const slug = data.store || store;
        setStores(data.stores || []);
        setActiveStore(slug);
        setItems(data.items || []);
        setMeta(data);
        setSelected(new Set());
        setErrors({});
        setDest((current) => (current.length && current.every((s) => (data.stores || []).some((x) => x.slug === s)) && store === slug ? current : [slug]));
        anchorRef.current = null;
        setLoading(false);
      })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        setLoading(false);
        setError('Could not load the shelf. Try again.');
      });
  }

  useEffect(() => {
    api('/api/stores')
      .then((data) => load(data.stores?.[0]?.slug || ''))
      .catch(() => load(''));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!moreOpen) return undefined;
    function away(e) { if (moreRef.current && !moreRef.current.contains(e.target)) setMoreOpen(false); }
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [moreOpen]);

  function switchStore(slug) {
    setSeasonFilter('auto');
    setDest([slug]);
    load(slug, 'auto');
  }

  const counts = useMemo(() => ({
    all: items.length,
    competitor: items.filter((i) => i.source !== 'find').length,
    find: items.filter((i) => i.source === 'find').length,
  }), [items]);

  const visible = useMemo(() => sortItems(
    sourceFilter === 'competitor' ? items.filter((i) => i.source !== 'find')
      : sourceFilter === 'find' ? items.filter((i) => i.source === 'find') : items,
    sort,
  ), [items, sourceFilter, sort]);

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

  function setOpt(id, patch) {
    setOpts((prev) => ({ ...prev, [id]: { ...(prev[id] || {}), ...patch } }));
  }

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape' && !showSettings && !detail) { setSelected(new Set()); anchorRef.current = null; }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showSettings, detail]);

  const storeName = (slug) => stores.find((s) => s.slug === slug)?.name || slug;
  const remaining = meta?.daily_remaining ?? 0;

  async function handleImport() {
    if (!selected.size || busy) return;
    if (!dest.length) { setBanner('Pick at least one store to import into.'); return; }
    setBusy(true);
    setBanner('');
    try {
      const ids = [...selected];
      const options = Object.fromEntries(ids.filter((id) => opts[id]).map((id) => [id, opts[id]]));
      const onlyHere = dest.length === 1 && dest[0] === activeStore;
      const data = await api('/api/shelf/import', { method: 'POST', body: { ids, options, ...(onlyHere ? {} : { stores: dest }) } });
      const acceptedIds = new Set((data.accepted || []).map((a) => a.id));
      const failed = (data.results || []).filter((r) => r.error);
      setItems((prev) => prev.filter((item) => !acceptedIds.has(item.id)));
      setSelected(new Set(failed.map((r) => r.id)));
      setErrors(Object.fromEntries(failed.map((r) => [r.id, r.error])));
      if (data.capMessage) setBanner(data.capMessage);
      const done = (data.accepted || []).length;
      const where = dest.map(storeName).join(' + ');
      setToast({ msg: `Imported ${done} → ${where}${failed.length ? ` · ${failed.length} failed` : ''}`, type: failed.length ? 'warn' : 'ok', action: done ? { label: 'Imports', run: () => { window.location.hash = '#imports'; } } : null });
      setMeta((m) => m && ({ ...m, daily_used: (m.daily_used || 0) + (dest.includes(activeStore) ? done : 0), daily_remaining: Math.max(0, (m.daily_remaining || 0) - (dest.includes(activeStore) ? done : 0)) }));
    } catch (err) {
      setBanner(err.message || 'Import failed.');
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
        return [...removed.filter((i) => back.has(i.id) && !have.has(i.id)), ...prev];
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
      const gone = new Set((data.dismissed || []).map(Number));
      const removed = items.filter((item) => gone.has(item.id));
      setItems((prev) => prev.filter((item) => !gone.has(item.id)));
      setSelected((prev) => new Set([...prev].filter((id) => !gone.has(id))));
      setToast({ msg: `Dismissed ${gone.size}`, type: 'ok', action: { label: 'Undo', run: () => undoDismiss([...gone], removed) } });
    } catch (err) {
      setBanner(err.message || 'Dismiss failed.');
    } finally {
      setBusy(false);
    }
  }

  async function addMore(mode) {
    if (filling) return;
    setMoreOpen(false);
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

  function toggleDest(slug) {
    setDest((current) => (current.includes(slug) ? current.filter((s) => s !== slug) : [...current, slug]));
  }

  const n = selected.size;
  const selectedOn = n > 0 && [...selected].every((id) => opts[id]?.generate_images);
  const open = meta?.open ?? items.length;
  const limit = (meta?.quota || 100) + (meta?.overflow || 0);
  const full = open >= limit;
  const hidden = meta?.hidden_off_season || 0;
  const detailItem = detail != null ? items.find((i) => i.id === detail) || null : null;

  return (
    <div className="pk">
      <header className="pk-head">
        {stores.length > 1 ? (
          <div className="pk-stores" role="tablist" aria-label="Store">
            {stores.map((s) => (
              <button key={s.slug} type="button" role="tab" aria-selected={activeStore === s.slug} className={`pk-store${activeStore === s.slug ? ' on' : ''}`} onClick={() => switchStore(s.slug)}>{s.name}</button>
            ))}
          </div>
        ) : null}
        <p className="pk-meta">
          <span className={full ? 'full' : ''} title="Open picks / shelf size">{open}/{limit}</span>
          <span title="Imports left today for this store">{remaining} left today</span>
          {meta?.current_season ? <span title="Season used to rank picks">{cap(meta.current_season === 'evergreen' ? 'between seasons' : meta.current_season)}</span> : null}
        </p>
        <span className="pk-grow" />
        <div className="pk-seg" role="group" aria-label="Source">
          {[['all', 'All', counts.all], ['competitor', 'Competitors', counts.competitor], ['find', '1688', counts.find]].map(([key, label, count]) => (
            <button key={key} type="button" className={sourceFilter === key ? 'on' : ''} aria-pressed={sourceFilter === key} onClick={() => { setSourceFilter(key); setSelected(new Set()); }}>
              {label}<small>{count}</small>
            </button>
          ))}
        </div>
        <div className="pk-seg" role="group" aria-label="Sort">
          {SORTS.map(([key, label]) => (
            <button key={key} type="button" className={sort === key ? 'on' : ''} aria-pressed={sort === key} onClick={() => setSort(key)}>{label}</button>
          ))}
        </div>
        <button type="button" className={`pk-chip${seasonFilter === 'all' ? ' on' : ''}`} aria-pressed={seasonFilter === 'all'} title="Off-season picks are hidden by default" onClick={() => { const next = seasonFilter === 'auto' ? 'all' : 'auto'; setSeasonFilter(next); load(activeStore, next); }}>
          {seasonFilter === 'auto' ? `In season${hidden ? ` · ${hidden} hidden` : ''}` : 'All seasons'}
        </button>
        <div className="pk-menu" ref={moreRef}>
          <button type="button" className="pk-chip" disabled={Boolean(filling) || full} aria-expanded={moreOpen ? 'true' : 'false'} title={full ? 'Shelf is full' : 'Add picks into free slots'} onClick={() => setMoreOpen((o) => !o)}>
            {filling ? 'Adding…' : full ? 'Shelf full' : 'Ask for more'}
          </button>
          {moreOpen ? (
            <div className="pk-menu-list" role="menu">
              <button type="button" role="menuitem" onClick={() => addMore('more')}>Up to 24 more</button>
              <button type="button" role="menuitem" onClick={() => addMore('full')}>Fill to {limit}</button>
            </div>
          ) : null}
        </div>
        <button type="button" className="pk-icon" aria-label="Shelf settings" title="Shelf settings" onClick={() => setShowSettings(true)}>
          <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><path d="M3 6h14M3 14h14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /><circle cx="7" cy="6" r="2" fill="var(--bg)" stroke="currentColor" strokeWidth="1.5" /><circle cx="13" cy="14" r="2" fill="var(--bg)" stroke="currentColor" strokeWidth="1.5" /></svg>
        </button>
      </header>

      {banner ? (
        <div className="pk-banner" role="alert">
          <span>{banner}</span>
          <button type="button" aria-label="Close" onClick={() => setBanner('')}>×</button>
        </div>
      ) : null}

      {loading ? <p className="pk-empty">Loading…</p> : null}
      {!loading && error ? <p className="pk-empty err">{error}</p> : null}
      {!loading && !error && !items.length ? (
        <p className="pk-empty">Shelf is empty. {meta?.next_refill_at ? `Next refill ${new Date(meta.next_refill_at).toLocaleDateString()}.` : ''} <button type="button" className="pk-link" onClick={() => addMore('more')}>Ask for more</button></p>
      ) : null}

      {!loading && !error && items.length > 0 ? (
        <div className="pk-grid">
          {visible.map((item) => (
            <PickCard
              key={item.id}
              item={item}
              selected={selected.has(item.id)}
              opt={opts[item.id] || {}}
              onToggle={toggle}
              onOpt={setOpt}
              onOpen={setDetail}
              onDismiss={(id) => dismiss([id])}
              error={errors[item.id]}
            />
          ))}
        </div>
      ) : null}

      <div className={`pk-bar${n ? ' active' : ''}`} role="toolbar" aria-label="Selection">
        <span className="pk-bar-count">{n ? `${n} selected` : `${visible.length} picks`}</span>
        <button type="button" className="pk-ghost" disabled={!visible.length || n === visible.length} onClick={() => setSelected(new Set(visible.map((i) => i.id)))}>All</button>
        {n ? <button type="button" className="pk-ghost" onClick={() => { setSelected(new Set()); anchorRef.current = null; }}>Clear</button> : null}
        {n ? (
          <button type="button" className={`pk-ghost${selectedOn ? ' on' : ''}`} title="Photo generation for the selected picks" onClick={() => { for (const id of selected) setOpt(id, { generate_images: !selectedOn }); }}>
            Photos {selectedOn ? 'on' : 'off'}
          </button>
        ) : null}
        <span className="pk-grow" />
        {stores.length > 1 ? (
          <div className="pk-dest" role="group" aria-label="Import into">
            <span>Into</span>
            {stores.map((s) => (
              <button key={s.slug} type="button" className={dest.includes(s.slug) ? 'on' : ''} aria-pressed={dest.includes(s.slug)} onClick={() => toggleDest(s.slug)}>
                {s.name}
              </button>
            ))}
          </div>
        ) : null}
        <button type="button" className="pk-ghost danger" disabled={!n || busy} onClick={() => dismiss([...selected])}>Dismiss</button>
        <button type="button" className="pk-primary" disabled={!n || busy || !dest.length} onClick={handleImport}>
          {busy ? 'Importing…' : `Import${n ? ` ${n}` : ''}`}
        </button>
      </div>

      {detailItem ? <DetailSheet item={detailItem} opt={opts[detailItem.id] || {}} onOpt={setOpt} onClose={() => setDetail(null)} /> : null}

      {toast ? <Toast key={toast.msg} msg={toast.msg} type={toast.type} action={toast.action} onDone={() => setToast(null)} /> : null}

      {showSettings ? (
        <SettingsPanel activeStore={activeStore} initialSettings={meta?.settings} onClose={() => setShowSettings(false)} onSaved={() => load(activeStore)} />
      ) : null}
    </div>
  );
}
