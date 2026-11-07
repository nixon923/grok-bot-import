import { useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { money } from './format.js';
import { ImagePanel } from './ImagePanel.jsx';
import { Banner } from './ui.jsx';

const ASPECTS = ['1:1', '4:5', '3:4', '9:16', '16:9'];
const STATUSES = ['candidate', 'approved', 'rejected', 'generating', 'published', 'failed', 'all'];

function stockLine(rows) {
  if (!rows?.length) return null;
  const live = rows.filter((row) => !row.oos && row.qty !== 0).length;
  return { live, total: rows.length, blocked: live === 0 };
}

export function PicksPage() {
  const [rows, setRows] = useState(null);
  const [counts, setCounts] = useState({});
  const [facets, setFacets] = useState({ weeks: [], categories: [] });
  const [stores, setStores] = useState([]);
  const [library, setLibrary] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [storeFilter, setStoreFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('candidate');
  const [weekFilter, setWeekFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [selected, setSelected] = useState(() => new Set());
  const [focus, setFocus] = useState(0);
  const [help, setHelp] = useState(false);

  async function reload() {
    const params = new URLSearchParams();
    if (statusFilter !== 'all') params.set('status', statusFilter);
    if (storeFilter !== 'all') params.set('store', storeFilter);
    if (weekFilter !== 'all') params.set('week', weekFilter);
    if (categoryFilter !== 'all') params.set('category_path', categoryFilter);
    const data = await api(`/api/candidates?${params}`);
    setRows(data.candidates);
    setCounts(data.counts || {});
    setFacets(data.facets || { weeks: [], categories: [] });
    return data.candidates;
  }

  useEffect(() => {
    let stop = false;
    Promise.all([api('/api/stores'), api('/api/prompt-library')])
      .then(([storeData, libraryData]) => {
        if (stop) return;
        setStores(storeData.stores);
        setLibrary(libraryData.categories || []);
      })
      .catch((err) => {
        if (!stop) setError(err.message);
      });
    return () => {
      stop = true;
    };
  }, []);

  useEffect(() => {
    let stop = false;
    let timer;
    async function tick() {
      try {
        const params = new URLSearchParams();
        if (statusFilter !== 'all') params.set('status', statusFilter);
        if (storeFilter !== 'all') params.set('store', storeFilter);
        if (weekFilter !== 'all') params.set('week', weekFilter);
        if (categoryFilter !== 'all') params.set('category_path', categoryFilter);
        const data = await api(`/api/candidates?${params}`);
        if (stop) return;
        setRows(data.candidates);
        setCounts(data.counts || {});
        setFacets(data.facets || { weeks: [], categories: [] });
        const live = data.candidates.some((row) => row.status === 'generating' || ['queued', 'running'].includes(row.latest_job?.status));
        timer = setTimeout(tick, live ? 1200 : 5000);
      } catch (err) {
        if (!stop) setError(err.message);
        timer = setTimeout(tick, 5000);
      }
    }
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [storeFilter, statusFilter, weekFilter, categoryFilter]);

  const visible = rows || [];
  const focused = visible[Math.min(focus, Math.max(visible.length - 1, 0))] || null;
  const selectedIds = visible.filter((row) => selected.has(row.id)).map((row) => row.id);
  const exampleCount = visible.filter((row) => row.example).length;

  useEffect(() => {
    setFocus(0);
    setSelected(new Set());
  }, [storeFilter, statusFilter, weekFilter, categoryFilter]);

  function backgroundsFor(path) {
    return library.find((category) => category.path === path)?.backgrounds || [];
  }

  async function saveRow(id, body) {
    setBusy(id);
    setError('');
    try {
      const previous = (rows || []).find((row) => row.id === id);
      const data = await api(`/api/candidates/${id}`, { method: 'PUT', body });
      setRows((current) => (current || []).map((row) => (row.id === id ? data.candidate : row)));
      if (previous && previous.status !== data.candidate.status) {
        setCounts((current) => ({
          ...current,
          [previous.status]: Math.max(0, (current[previous.status] || 0) - 1),
          [data.candidate.status]: (current[data.candidate.status] || 0) + 1,
        }));
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function reviewMany(body) {
    if (!selectedIds.length) return;
    setBusy('bulk');
    setError('');
    try {
      const data = await api('/api/candidates/review', { method: 'POST', body: { ids: selectedIds, ...body } });
      if (data.errors?.length) setError(data.errors[0].error);
      else setNotice(`${data.updated} updated.`);
      await reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function pushSelected() {
    const ids = visible.filter((row) => selected.has(row.id) && ['approved', 'failed', 'published'].includes(row.status)).map((row) => row.id);
    if (!ids.length) {
      setError('Import yes on the cards you want, then push.');
      return;
    }
    setBusy('push');
    setError('');
    try {
      const data = await api('/api/jobs', { method: 'POST', body: { candidate_ids: ids } });
      const failed = (data.errors || []).length;
      setNotice(`Queued ${data.jobs?.length || 0}.${failed ? ` ${failed} could not start.` : ''}`);
      await reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function removeExamples() {
    setBusy('examples');
    setError('');
    try {
      const data = await api('/api/examples', { method: 'DELETE' });
      setNotice(`Removed ${data.removed} example picks.`);
      setSelected(new Set());
      await reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  function toggleSelect(id) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  useEffect(() => {
    function onKey(event) {
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key;
      if (!visible.length) return;
      if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'j') {
        event.preventDefault();
        setFocus((index) => Math.min(visible.length - 1, index + 1));
      } else if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'k') {
        event.preventDefault();
        setFocus((index) => Math.max(0, index - 1));
      } else if (key === 'y' || key === 'Y') {
        if (focused) saveRow(focused.id, { import_decision: 'yes' });
      } else if (key === 'n' || key === 'N') {
        if (focused) saveRow(focused.id, { import_decision: 'no' });
      } else if (key === 'g' || key === 'G') {
        if (focused) saveRow(focused.id, { generate_images: !focused.generate_images });
      } else if (key === 'x' || key === 'X') {
        if (focused) toggleSelect(focused.id);
      } else if (key === 'A' && event.shiftKey) {
        setSelected(new Set(visible.map((row) => row.id)));
      } else if (key === '?') {
        setHelp((open) => !open);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const weeks = useMemo(() => facets.weeks || [], [facets]);
  const categories = useMemo(() => facets.categories || [], [facets]);
  const sharedCategory = selectedIds.length
    ? visible.filter((row) => selected.has(row.id)).every((row, _index, list) => row.category_path && row.category_path === list[0].category_path)
    : false;
  const bulkBackgrounds = sharedCategory
    ? backgroundsFor(visible.find((row) => selected.has(row.id))?.category_path)
    : [];

  return (
    <div className="picks-page">
      <header className="page-head tight">
        <div>
          <p className="kicker">Weekly review</p>
          <h1>Picks</h1>
          <p className="deck">Yes to import. Yes again if this one should get new images. Arrows move. Y and N decide. G toggles images. X selects.</p>
        </div>
        <p className="remain" aria-live="polite">{counts.candidate || 0} waiting</p>
      </header>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      {exampleCount ? (
        <div className="example-banner">
          <p>Cards marked Example are sample data, not real suppliers.</p>
          <button className="btn ghost" type="button" disabled={busy === 'examples'} onClick={removeExamples}>Remove examples</button>
        </div>
      ) : null}
      <div className="pick-filters">
        <label>
          <span>Shop</span>
          <select value={storeFilter} onChange={(event) => setStoreFilter(event.target.value)}>
            <option value="all">All shops</option>
            {stores.map((store) => <option key={store.slug} value={store.slug}>{store.name}</option>)}
          </select>
        </label>
        <label>
          <span>Week</span>
          <select value={weekFilter} onChange={(event) => setWeekFilter(event.target.value)}>
            <option value="all">All weeks</option>
            {weeks.map((week) => <option key={week} value={week}>{week}</option>)}
          </select>
        </label>
        <label>
          <span>Status</span>
          <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            {STATUSES.map((status) => (
              <option key={status} value={status}>{status}{counts[status] != null && status !== 'all' ? ` (${counts[status] || 0})` : ''}</option>
            ))}
          </select>
        </label>
        <label>
          <span>Category</span>
          <select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)}>
            <option value="all">All categories</option>
            {categories.map((path) => <option key={path} value={path}>{path}</option>)}
          </select>
        </label>
        <button className="btn ghost help-btn" type="button" onClick={() => setHelp((open) => !open)}>Keys</button>
      </div>
      {help ? (
        <p className="key-help">Desktop: arrows or J/K move · Y import · N skip · G images · X select · Shift+A select visible · ? hide this</p>
      ) : null}
      {focused ? (
        <ImagePanel
          row={focused}
          onUpdated={(candidate) => setRows((current) => (current || []).map((item) => (item.id === candidate.id ? candidate : item)))}
        />
      ) : null}
      {rows === null ? <p className="muted">Loading picks…</p> : null}
      {rows && !visible.length ? <p className="empty">Nothing in this filter.</p> : null}
      <div className="picks">
        {visible.map((row, index) => {
          const symbol = row.currency_symbol || '';
          const beroas = row.beroas;
          const stock = stockLine(row.variant_stock);
          const backgrounds = backgroundsFor(row.category_path);
          const on = index === focus;
          return (
            <article
              key={row.id}
              className={`pick ${on ? 'on' : ''} ${selected.has(row.id) ? 'picked' : ''}`}
              tabIndex={on ? 0 : -1}
              onFocus={() => setFocus(index)}
            >
              <div className="pick-top">
                <label className="pick-check">
                  <input
                    type="checkbox"
                    checked={selected.has(row.id)}
                    aria-label={`Select ${row.keyword_title}`}
                    onChange={() => toggleSelect(row.id)}
                  />
                </label>
                {row.example ? <span className="pill example">Example</span> : null}
                <span className="pill" data-status={row.status}>{row.status}</span>
              </div>
              {row.image_status ? <span className="pill" data-status={row.image_status}>{row.image_status.replaceAll('_', ' ')}</span> : null}
              {(row.generation?.url || row.curation?.kept?.[0]?.url || row.supplier_image_url) ? (
                <img className="pick-shot" src={row.generation?.status === 'passed' ? row.generation.url : (row.curation?.kept?.find((item) => item.reference)?.url || row.curation?.kept?.[0]?.url || row.supplier_image_url)} alt="" />
              ) : (
                <div className="pick-shot ph" aria-hidden="true">{(row.keyword_title || '?').slice(0, 1)}</div>
              )}
              <h2>{row.keyword_title}</h2>
              <p className="pick-meta">
                {row.store_name} · {row.week_tag || 'no week'} · {row.category_path || row.category || 'no category'}
              </p>
              <dl className="pick-stats">
                <div>
                  <dt>Competitor</dt>
                  <dd>{row.competitor_price == null ? '—' : money(symbol, row.competitor_price)}</dd>
                </div>
                <div>
                  <dt>Suggested</dt>
                  <dd>{money(symbol, row.suggested_price)}</dd>
                </div>
                <div>
                  <dt>COGS</dt>
                  <dd>{money(symbol, row.pricing?.landed)}</dd>
                </div>
                <div>
                  <dt title={beroas ? `${beroas.formula}. Fees ${symbol}${beroas.fees} = ${beroas.fees_formula}. Card ${beroas.assumptions.payment_fee_pct}% + ${symbol}${beroas.assumptions.payment_fee_fixed}, platform ${beroas.assumptions.platform_fee_pct}%.` : 'Price does not cover COGS and fees.'}>
                    BEROAS
                  </dt>
                  <dd>{beroas?.beroas == null ? '—' : beroas.beroas.toFixed(2)}</dd>
                </div>
              </dl>
              {stock ? (
                <p className={`stock-line ${stock.blocked ? 'bad' : ''}`}>
                  {stock.blocked ? 'All variants out of stock' : `In stock ${stock.live} of ${stock.total}`}
                </p>
              ) : null}
              <p className="pick-links">
                {row.competitor_url ? <a href={row.competitor_url} target="_blank" rel="noreferrer">Original</a> : <span>No original link</span>}
                {row.supplier_url ? <a href={row.supplier_url} target="_blank" rel="noreferrer">Supplier</a> : null}
              </p>
              <div className="yesno" role="group" aria-label="Import">
                <button
                  type="button"
                  className={row.status === 'approved' ? 'on yes' : ''}
                  disabled={busy === row.id}
                  onClick={() => saveRow(row.id, { import_decision: 'yes' })}
                >
                  Import yes
                </button>
                <button
                  type="button"
                  className={row.status === 'rejected' ? 'on no' : ''}
                  disabled={busy === row.id}
                  onClick={() => saveRow(row.id, { import_decision: 'no' })}
                >
                  No
                </button>
              </div>
              <div className="yesno" role="group" aria-label="Generate images">
                <button
                  type="button"
                  className={row.generate_images ? 'on yes' : ''}
                  disabled={busy === row.id}
                  onClick={() => saveRow(row.id, { generate_images: true })}
                >
                  Images yes
                </button>
                <button
                  type="button"
                  className={!row.generate_images ? 'on no' : ''}
                  disabled={busy === row.id}
                  onClick={() => saveRow(row.id, { generate_images: false })}
                >
                  No
                </button>
              </div>
              {row.generate_images ? (
                <div className="pick-extra">
                  <label>
                    <span>Background</span>
                    <select
                      value={row.background_key || ''}
                      disabled={!backgrounds.length || busy === row.id}
                      onChange={(event) => saveRow(row.id, { background_key: event.target.value })}
                    >
                      {!backgrounds.length ? <option value="">Written into the prompt</option> : null}
                      {backgrounds.length ? <option value="">Choose</option> : null}
                      {backgrounds.map((background) => (
                        <option key={background.id} value={background.name}>{background.name}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    <span>Ratio</span>
                    <select
                      value={ASPECTS.includes(row.aspect_ratio) ? row.aspect_ratio : '1:1'}
                      disabled={busy === row.id}
                      onChange={(event) => saveRow(row.id, { aspect_ratio: event.target.value })}
                    >
                      {ASPECTS.map((ratio) => <option key={ratio}>{ratio}</option>)}
                    </select>
                  </label>
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
      {selectedIds.length ? (
        <div className="bulk-bar">
          <strong>{selectedIds.length} selected</strong>
          <button className="btn" type="button" disabled={busy === 'bulk'} onClick={() => reviewMany({ import_decision: 'yes' })}>Import yes</button>
          <button className="btn ghost" type="button" disabled={busy === 'bulk'} onClick={() => reviewMany({ import_decision: 'no' })}>Import no</button>
          <button className="btn ghost" type="button" disabled={busy === 'bulk'} onClick={() => reviewMany({ generate_images: true })}>Images on</button>
          <button className="btn ghost" type="button" disabled={busy === 'bulk'} onClick={() => reviewMany({ generate_images: false })}>Images off</button>
          <select
            aria-label="Bulk aspect ratio"
            defaultValue=""
            onChange={(event) => {
              if (event.target.value) reviewMany({ aspect_ratio: event.target.value });
              event.target.value = '';
            }}
          >
            <option value="">Aspect</option>
            {ASPECTS.map((ratio) => <option key={ratio}>{ratio}</option>)}
          </select>
          <select
            aria-label="Bulk background"
            defaultValue=""
            disabled={!bulkBackgrounds.length}
            onChange={(event) => {
              if (event.target.value) reviewMany({ background_key: event.target.value, generate_images: true });
              event.target.value = '';
            }}
          >
            <option value="">{bulkBackgrounds.length ? 'Background' : 'Same category for backgrounds'}</option>
            {bulkBackgrounds.map((background) => (
              <option key={background.id} value={background.name}>{background.name}</option>
            ))}
          </select>
          <button className="btn" type="button" disabled={busy === 'push'} onClick={pushSelected}>Push drafts</button>
          <button className="btn ghost" type="button" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      ) : null}
    </div>
  );
}
