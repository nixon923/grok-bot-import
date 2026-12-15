import { useCallback, useEffect, useRef, useState } from 'react';
import { useStores } from '../useStores.js';
import { api } from '../api.js';

const SEASONS = ['Evergreen', 'Summer', 'Winter'];
const PERF_TIERS = ['new', 'zombie', 'champion', 'waster', 'potential', 'sleeper'];

const PERF_COLORS = {
  champion: '#34d399',
  potential: '#6ee7b7',
  sleeper: '#94a3b8',
  new: '#93c5fd',
  zombie: '#64748b',
  waster: '#f87171',
  '': '#475569',
};

const SEASON_COLORS = {
  Evergreen: '#6ee7b7',
  Summer: '#fbbf24',
  Winter: '#93c5fd',
  '': '#475569',
};

function PerfBadge({ label }) {
  if (!label) return null;
  return (
    <span
      className="label-badge"
      style={{ '--badge-color': PERF_COLORS[label] || PERF_COLORS[''] }}
    >
      {label}
    </span>
  );
}

function SeasonBadge({ season }) {
  const s = season || 'Evergreen';
  return (
    <span
      className="label-badge"
      style={{ '--badge-color': SEASON_COLORS[s] || SEASON_COLORS[''] }}
    >
      {s}
    </span>
  );
}

function fmt(n) {
  if (n == null || n === '') return '—';
  const v = Number(n);
  if (!isFinite(v)) return '—';
  return v.toFixed(2);
}

function fmtMoney(n, symbol = '£') {
  if (n == null) return '—';
  const v = Number(n);
  if (!isFinite(v)) return '—';
  return `${symbol}${v.toFixed(2)}`;
}

export function LabelsPage() {
  const { stores, first } = useStores();
  const [storeSel, setStoreSel] = useState('');
  const STORE = storeSel || first;
  const [view, setView] = useState('items'); // items | queue | history | settings | scan
  const [settings, setSettings] = useState(null);
  const [parents, setParents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [filters, setFilters] = useState({ season: '', perf: '', locked: '', overridden: '', pending: '' });
  const [expanded, setExpanded] = useState(new Set());
  const [selected, setSelected] = useState(new Set()); // set of product_ids
  const [lastSelectedIdx, setLastSelectedIdx] = useState(null);
  const [page, setPage] = useState(1);
  const [bulkSeason, setBulkSeason] = useState('');
  const [bulkPerf, setBulkPerf] = useState('');

  // Settings form state
  const [settingsForm, setSettingsForm] = useState(null);
  const [settingsSaving, setSettingsSaving] = useState(false);

  // Scan state
  const [scanReport, setScanReport] = useState(null);
  const [scanning, setScanning] = useState(false);

  // Queue state
  const [queueData, setQueueData] = useState(null);
  const [pushing, setPushing] = useState(false);

  // History state
  const [batches, setBatches] = useState([]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(q.trim()), 250);
    return () => clearTimeout(timer);
  }, [q]);

  const loadSettings = useCallback(async () => {
    try {
      if (!STORE) return;
      const { settings: s } = await api(`/api/labelizer/settings?store=${STORE}`);
      setSettings(s);
      setSettingsForm(s);
      if (s?.preflight?.scan) setScanReport(s.preflight.scan);
    } catch (err) {
      setError(err.message);
    }
  }, [STORE]);

  const loadItems = useCallback(async () => {
    if (!STORE) return;
    setLoading(true);
    try {
      const params = new URLSearchParams({
        store: STORE,
        q: debouncedQ,
        ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
        page,
        limit: 50,
      });
      const { parents: data } = await api(`/api/labelizer/items?${params}`);
      setParents(data || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [STORE, debouncedQ, filters, page]);

  const loadQueue = useCallback(async () => {
    try {
      if (!STORE) return;
      const data = await api(`/api/labelizer/queue?store=${STORE}`);
      setQueueData(data);
    } catch (err) {
      setError(err.message);
    }
  }, [STORE]);

  const loadHistory = useCallback(async () => {
    try {
      if (!STORE) return;
      const { batches: data } = await api(`/api/labelizer/history?store=${STORE}`);
      setBatches(data || []);
    } catch (err) {
      setError(err.message);
    }
  }, [STORE]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    if (view === 'items') loadItems();
    else if (view === 'queue') loadQueue();
    else if (view === 'history') loadHistory();
  }, [view, loadItems, loadQueue, loadHistory]);

  function showToast(msg, ms = 3000) {
    setToast(msg);
    setTimeout(() => setToast(''), ms);
  }

  async function runScan() {
    setScanning(true);
    try {
      const { report } = await api(`/api/labelizer/scan`, { method: 'POST', body: { store: STORE } });
      setScanReport(report);
      await loadSettings();
      showToast('Scan complete.');
    } catch (err) {
      showToast(`Scan failed: ${err.message}`, 6000);
    } finally {
      setScanning(false);
    }
  }

  async function confirmScan() {
    try {
      await api(`/api/labelizer/scan/confirm`, { method: 'POST', body: { store: STORE } });
      await loadSettings();
      showToast('Scan confirmed. Writes are now enabled.');
    } catch (err) {
      showToast(err.message, 5000);
    }
  }

  async function saveSettings() {
    setSettingsSaving(true);
    try {
      await api(`/api/labelizer/settings?store=${STORE}`, { method: 'PUT', body: settingsForm });
      await loadSettings();
      showToast('Settings saved.');
    } catch (err) {
      showToast(err.message, 5000);
    } finally {
      setSettingsSaving(false);
    }
  }

  async function runEngine(dry_run = true) {
    try {
      const result = await api(`/api/labelizer/engine/run`, { method: 'POST', body: { store: STORE, dry_run } });
      if (dry_run) {
        showToast(`Preview: ${result.changes} label change(s) would be queued.`);
      } else {
        showToast(`Engine ran: ${result.changes} change(s) queued.`);
        await loadItems();
      }
    } catch (err) {
      showToast(err.message, 5000);
    }
  }

  async function doPush() {
    setPushing(true);
    try {
      const result = await api(`/api/labelizer/queue/push`, { method: 'POST', body: { store: STORE } });
      showToast(`Pushed ${result.pushed} item(s). Failed: ${result.failed}.`);
      await loadQueue();
    } catch (err) {
      showToast(err.message, 6000);
    } finally {
      setPushing(false);
    }
  }

  async function undoBatch(batch_id) {
    try {
      const result = await api(`/api/labelizer/queue/undo/${batch_id}`, { method: 'POST', body: { store: STORE } });
      showToast(`Undone ${result.undone} item(s).`);
      await loadHistory();
    } catch (err) {
      showToast(err.message, 5000);
    }
  }

  async function bulkAction(action) {
    const productIds = [...selected];
    if (!productIds.length) return;

    // product_ids may span pages (select-all-filtered); the server expands them to variant item_ids.
    const body = { store: STORE, action, product_ids: productIds };
    if (action === 'set_season') body.season = bulkSeason;
    if (action === 'set_perf') body.perf_label = bulkPerf;

    try {
      const result = await api(`/api/labelizer/bulk`, { method: 'POST', body });
      showToast(`Done. ${result.queued ?? result.locked ?? result.unlocked ?? result.reset ?? 0} item(s) affected.`);
      setSelected(new Set());
      await loadItems();
    } catch (err) {
      showToast(err.message, 5000);
    }
  }

  function toggleExpand(productId) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  }

  function toggleSelect(productId, idx, event) {
    if (event.shiftKey && lastSelectedIdx != null) {
      const lo = Math.min(idx, lastSelectedIdx);
      const hi = Math.max(idx, lastSelectedIdx);
      setSelected((prev) => {
        const next = new Set(prev);
        for (let i = lo; i <= hi; i++) {
          if (parents[i]) next.add(parents[i].product_id);
        }
        return next;
      });
    } else {
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(productId)) next.delete(productId);
        else next.add(productId);
        return next;
      });
      setLastSelectedIdx(idx);
    }
  }

  async function toggleSelectAll() {
    // Select-all-filtered: every product matching the current search + filters, across all pages.
    if (selected.size > 0) {
      setSelected(new Set());
      return;
    }
    try {
      const params = new URLSearchParams({
        store: STORE,
        q: debouncedQ,
        ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
      });
      const { product_ids: ids } = await api(`/api/labelizer/items/ids?${params}`);
      setSelected(new Set(ids || []));
      showToast(`Selected ${ids?.length ?? 0} product(s) matching the filters.`);
    } catch (err) {
      showToast(err.message, 5000);
    }
  }

  function setFilter(key, val) {
    setFilters((prev) => ({ ...prev, [key]: prev[key] === val ? '' : val }));
    setSelected(new Set());
    setPage(1);
  }

  const writesEnabled = Boolean(settings?.preflight?.scan_reviewed);
  const merchantConfigured = Boolean(settings?.merchant_configured);

  return (
    <div className="labels-page">
      {toast ? <div className="banner ok labels-toast">{toast}</div> : null}

      {/* Header */}
      <div className="labels-header">
        <div className="labels-header-left">
          <h1 className="labels-title">Labels</h1>
          <select className="labels-store" value={STORE} onChange={(e) => setStoreSel(e.target.value)} aria-label="Store">
            {stores.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
          </select>
          {settings?.paused ? <span className="badge red">Paused</span> : null}
          {writesEnabled ? null : <span className="badge grey">Writes off</span>}
        </div>
        <div className="labels-header-right">
          <nav className="labels-tabs" role="tablist">
            {[['items', 'Items'], ['queue', 'Queue'], ['history', 'History'], ['scan', 'Scan'], ['settings', 'Settings']].map(([id, label]) => (
              <button
                key={id}
                role="tab"
                aria-selected={view === id}
                className={`labels-tab${view === id ? ' active' : ''}`}
                onClick={() => setView(id)}
              >
                {label}
              </button>
            ))}
          </nav>
        </div>
      </div>

      {error ? <div className="banner bad">{error}</div> : null}

      {/* Day-1 rollout notice */}
      {settings?.rollout_day === 1 && (
        <div className="labels-day1">
          <p><strong>Day 1 rollout</strong> — only 1 item will be pushed today.</p>
          <p>Queue your best item, push it, then verify tomorrow before scaling up.</p>
        </div>
      )}

      {/* ── Items view ─────────────────────────────────────────────────────── */}
      {view === 'items' && (
        <div className="labels-items">
          <div className="labels-toolbar">
            <input
              className="search-input"
              placeholder="Search products…"
              value={q}
              onChange={(e) => { setQ(e.target.value); setSelected(new Set()); setPage(1); }}
            />
            <div className="filter-chips">
              {SEASONS.map((s) => (
                <button
                  key={s}
                  className={`chip${filters.season === s ? ' active' : ''}`}
                  onClick={() => setFilter('season', s)}
                >
                  {s}
                </button>
              ))}
              {PERF_TIERS.map((t) => (
                <button
                  key={t}
                  className={`chip${filters.perf === t ? ' active' : ''}`}
                  onClick={() => setFilter('perf', t)}
                >
                  {t}
                </button>
              ))}
              <button
                className={`chip${filters.locked === '1' ? ' active' : ''}`}
                onClick={() => setFilter('locked', '1')}
              >
                locked
              </button>
              <button
                className={`chip${filters.overridden === '1' ? ' active' : ''}`}
                onClick={() => setFilter('overridden', '1')}
              >
                overridden
              </button>
              <button
                className={`chip${filters.pending === '1' ? ' active' : ''}`}
                onClick={() => setFilter('pending', '1')}
              >
                pending
              </button>
            </div>
            <div className="labels-toolbar-right">
              <button className="btn-sm" onClick={() => runEngine(true)}>Preview engine</button>
              <button className="btn-sm" onClick={() => runEngine(false)}>Run engine</button>
            </div>
          </div>

          {loading ? (
            <p className="loading">Loading…</p>
          ) : !parents.length ? (
            <div className="labels-empty">
              <p>No items. Run the engine or upsert item data first.</p>
            </div>
          ) : (
            <div className="labels-table-wrap">
              <table className="labels-table">
                <thead>
                  <tr>
                    <th>
                      <input
                        type="checkbox"
                        checked={parents.length > 0 && parents.every((p) => selected.has(p.product_id))}
                        title="Select every product matching the filters (all pages)"
                        onChange={toggleSelectAll}
                      />
                    </th>
                    <th></th>
                    <th className="col-id">Product</th>
                    <th>Season</th>
                    <th>Perf</th>
                    <th className="col-num">Variants</th>
                    <th className="col-num">Spend</th>
                    <th className="col-num">ROAS</th>
                    <th>GMC Labels</th>
                  </tr>
                </thead>
                <tbody>
                  {parents.map((parent, idx) => {
                    const isExpanded = expanded.has(parent.product_id);
                    const isSelected = selected.has(parent.product_id);
                    const statsAgg = parent.stats_agg || {};
                    const hasPending = parent.variants.some((v) => v.pending);
                    return [
                      <tr
                        key={parent.product_id}
                        className={`parent-row${isSelected ? ' selected' : ''}`}
                      >
                        <td>
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={(e) => toggleSelect(parent.product_id, idx, e)}
                          />
                        </td>
                        <td>
                          <button
                            className="expand-btn"
                            onClick={() => toggleExpand(parent.product_id)}
                            aria-label={isExpanded ? 'Collapse' : 'Expand'}
                          >
                            {isExpanded ? '▾' : '▸'}
                          </button>
                        </td>
                        <td className="col-id">
                          <span className="product-row-info">
                            {parent.image_url ? <img className="product-thumb" src={parent.image_url} alt="" /> : <span className="product-thumb empty" />}
                            <span>
                              <span className="product-title">{parent.title || parent.product_id}</span>
                              {parent.title && <span className="product-id-sub">{parent.product_id}</span>}
                            </span>
                          </span>
                          {hasPending && <span className="badge yellow">pending</span>}
                        </td>
                        <td>
                          <SeasonBadge season={parent.season} />
                          {parent.season_manual && <span className="badge grey">manual</span>}
                        </td>
                        <td>
                          <PerfBadge label={parent.perf_label_agg} />
                          {parent.perf_locked && <span className="lock-icon" title="Locked">🔒</span>}
                        </td>
                        <td className="col-num">{parent.variants.length}</td>
                        <td className="col-num">{fmtMoney(statsAgg.cost)}</td>
                        <td className="col-num">{fmt(statsAgg.roas)}</td>
                        <td className="col-gmc">—</td>
                      </tr>,
                      isExpanded && parent.variants.map((v) => (
                        <tr key={v.item_id} className="variant-row">
                          <td />
                          <td />
                          <td className="col-id variant-id">
                            <span>{v.item_id}</span>
                            {v.pending && <span className="badge yellow">pending</span>}
                          </td>
                          <td>
                            <SeasonBadge season={v.season_override ?? parent.season} />
                            {v.season_override != null && (
                              <span className="badge grey">override</span>
                            )}
                          </td>
                          <td>
                            <PerfBadge label={v.perf_label} />
                            {v.perf_source === 'inherited' && <span className="badge grey">inherited</span>}
                            {v.perf_source === 'manual' && <span className="badge grey">manual</span>}
                            {v.perf_locked && <span className="lock-icon" title="Locked">🔒</span>}
                          </td>
                          <td />
                          <td className="col-num">{fmtMoney(v.stats?.cost)}</td>
                          <td className="col-num">{fmt(v.stats?.roas)}</td>
                          <td className="col-gmc">
                            {v.gmc_labels && Object.entries(v.gmc_labels).map(([k, val]) => (
                              val ? <span key={k} className="gmc-label-pill">{k}: {val}</span> : null
                            ))}
                          </td>
                        </tr>
                      )),
                    ];
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination */}
          <div className="labels-pagination">
            <button className="btn-sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>← Prev</button>
            <span>Page {page}</span>
            <button className="btn-sm" disabled={parents.length < 50} onClick={() => setPage((p) => p + 1)}>Next →</button>
          </div>

          {/* Bulk action bar */}
          {selected.size > 0 && (
            <div className="bulk-bar">
              <span>{selected.size} selected</span>
              <select value={bulkSeason} onChange={(e) => setBulkSeason(e.target.value)}>
                <option value="">Set season…</option>
                {SEASONS.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
              {bulkSeason && (
                <button className="btn-sm" onClick={() => bulkAction('set_season')}>Apply</button>
              )}
              <select value={bulkPerf} onChange={(e) => setBulkPerf(e.target.value)}>
                <option value="">Set perf…</option>
                {PERF_TIERS.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              {bulkPerf && (
                <button className="btn-sm" onClick={() => bulkAction('set_perf')}>Apply</button>
              )}
              <button className="btn-sm" onClick={() => bulkAction('lock')}>Lock</button>
              <button className="btn-sm" onClick={() => bulkAction('unlock')}>Unlock</button>
              <button className="btn-sm" onClick={() => bulkAction('reset_to_parent')}>Reset to parent</button>
              <button className="btn-sm grey" onClick={() => setSelected(new Set())}>Clear</button>
            </div>
          )}
        </div>
      )}

      {/* ── Queue view ──────────────────────────────────────────────────────── */}
      {view === 'queue' && (
        <div className="labels-queue">
          <div className="labels-toolbar">
            <button className="btn-sm" onClick={loadQueue}>Refresh</button>
            {writesEnabled && !settings?.paused && (
              <button className="btn" disabled={pushing} onClick={doPush}>
                {pushing ? 'Pushing…' : 'Push batch'}
              </button>
            )}
            {settings?.paused && (
              <button className="btn-sm" onClick={() => api(`/api/labelizer/settings?store=${STORE}`, { method: 'PUT', body: { store: STORE, paused: false } }).then(loadSettings)}>
                Resume
              </button>
            )}
          </div>

          {queueData && (
            <div className="queue-summary">
              <span>Queued: <strong>{queueData.queued_count}</strong></span>
              <span>Cap: {queueData.daily_cap}/day</span>
              <span>Pushed today: {queueData.pushed_today}</span>
              {!writesEnabled && <span className="badge grey">Writes off — confirm scan first</span>}
              {settings?.paused && <span className="badge red">Paused</span>}
            </div>
          )}

          {queueData?.queued?.length ? (
            <table className="labels-table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Field</th>
                  <th>Old</th>
                  <th>New</th>
                  <th>Source</th>
                  <th>Queued</th>
                </tr>
              </thead>
              <tbody>
                {queueData.queued.map((row) => (
                  <tr key={row.id}>
                    <td className="col-id">{row.item_id}</td>
                    <td>{row.field}</td>
                    <td>{row.old_value || '—'}</td>
                    <td><strong>{row.new_value}</strong></td>
                    <td>{row.source}</td>
                    <td className="col-time">{timeAgo(row.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="loading">Queue is empty.</p>}
        </div>
      )}

      {/* ── History view ─────────────────────────────────────────────────────── */}
      {view === 'history' && (
        <div className="labels-history">
          <div className="labels-toolbar">
            <button className="btn-sm" onClick={loadHistory}>Refresh</button>
          </div>
          {batches.length ? (
            <table className="labels-table">
              <thead>
                <tr>
                  <th>Batch ID</th>
                  <th className="col-num">Items</th>
                  <th className="col-num">Changes</th>
                  <th>Pushed at</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {batches.map((b) => (
                  <tr key={b.batch_id}>
                    <td className="col-id">{b.batch_id}</td>
                    <td className="col-num">{b.item_count}</td>
                    <td className="col-num">{b.change_count}</td>
                    <td className="col-time">{timeAgo(b.pushed_at)}</td>
                    <td>
                      <button className="btn-sm grey" onClick={() => undoBatch(b.batch_id)}>Undo</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="loading">No history yet.</p>}
        </div>
      )}

      {/* ── Scan view ─────────────────────────────────────────────────────── */}
      {view === 'scan' && (
        <div className="labels-scan">
          <div className="labels-toolbar">
            <button className="btn" disabled={scanning || !merchantConfigured} onClick={runScan}>
              {scanning ? 'Scanning…' : 'Run Phase 0 Scan'}
            </button>
            {!merchantConfigured && (
              <span className="text-muted">Configure merchant_id + Composio connection in Settings first.</span>
            )}
          </div>

          {scanReport ? (
            <div className="scan-report">
              <div className="scan-meta">
                <span>Scanned {scanReport.scanned_at?.slice(0, 16).replace('T', ' ')}</span>
                <span>Products: {scanReport.product_count}</span>
              </div>

              <h3>Slot Usage</h3>
              <table className="labels-table">
                <thead>
                  <tr><th>Slot</th><th>Count</th><th>%</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {Object.entries(scanReport.slot_usage || {}).map(([slot, { count, pct }]) => (
                    <tr key={slot}>
                      <td>custom_label_{slot}</td>
                      <td className="col-num">{count}</td>
                      <td className="col-num">{pct}%</td>
                      <td>
                        {slot === '2' ? <span className="badge red">blocked</span>
                          : scanReport.occupied_slots?.includes(Number(slot)) ? <span className="badge yellow">occupied</span>
                          : <span className="badge green">free</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <h3>Suggested Slot Map</h3>
              <div className="scan-suggestion">
                <span>Season → slot {scanReport.suggested_slot_map?.season ?? '?'}</span>
                <span>Performance → slot {scanReport.suggested_slot_map?.performance ?? '?'}</span>
              </div>

              {scanReport.primary_source && (
                <>
                  <h3>Primary Feed</h3>
                  <dl className="scan-dl">
                    <dt>Name</dt><dd>{scanReport.primary_source.display_name}</dd>
                    <dt>ID</dt><dd>{scanReport.primary_source.id}</dd>
                    <dt>Feed Label</dt><dd>{scanReport.primary_source.feed_label || '—'}</dd>
                    <dt>Language</dt><dd>{scanReport.primary_source.content_language || '—'}</dd>
                  </dl>
                </>
              )}

              {scanReport.supplemental_sources?.length > 0 && (
                <>
                  <h3>Existing Supplemental Sources</h3>
                  <ul>
                    {scanReport.supplemental_sources.map((s) => (
                      <li key={s.id}>{s.display_name} ({s.id})</li>
                    ))}
                  </ul>
                </>
              )}

              {settings?.preflight?.scan_reviewed ? (
                <div className="banner ok">Scan confirmed. Writes are enabled.</div>
              ) : (
                <div className="scan-confirm">
                  <p>Review the slot map and primary feed details above, then confirm to enable writes.</p>
                  <button className="btn" onClick={confirmScan}>Confirm & Enable Writes</button>
                </div>
              )}
            </div>
          ) : (
            <p className="loading">No scan report yet. Run the scan first.</p>
          )}
        </div>
      )}

      {/* ── Settings view ─────────────────────────────────────────────────── */}
      {view === 'settings' && settingsForm && (
        <div className="labels-settings">
          <div className="settings-grid">
            <div className="settings-section">
              <h3>Merchant Connection</h3>
              <label className="field">
                <span>Merchant ID (GMC)</span>
                <input value={settingsForm.merchant_id || ''} onChange={(e) => setSettingsForm((f) => ({ ...f, merchant_id: e.target.value }))} />
              </label>
              <label className="field">
                <span>Composio Connected Account ID</span>
                <input
                  value={settingsForm.composio_connected_account_id === '(set)' ? '' : (settingsForm._composio_caid || '')}
                  placeholder={settingsForm.composio_connected_account_id === '(set)' ? '(already set — enter to change)' : ''}
                  onChange={(e) => setSettingsForm((f) => ({ ...f, _composio_caid: e.target.value, composio_connected_account_id: e.target.value }))}
                />
              </label>
            </div>

            <div className="settings-section">
              <h3>Performance Thresholds</h3>
              <label className="field">
                <span>Target ROAS</span>
                <input type="number" step="0.1" value={settingsForm.target_roas} onChange={(e) => setSettingsForm((f) => ({ ...f, target_roas: Number(e.target.value) }))} />
              </label>
              <label className="field">
                <span>Breakeven ROAS</span>
                <input type="number" step="0.1" value={settingsForm.breakeven_roas} onChange={(e) => setSettingsForm((f) => ({ ...f, breakeven_roas: Number(e.target.value) }))} />
              </label>
              <label className="field">
                <span>AOV (£)</span>
                <input type="number" step="1" value={settingsForm.aov} onChange={(e) => setSettingsForm((f) => ({ ...f, aov: Number(e.target.value) }))} />
              </label>
              <label className="field">
                <span>Window (days)</span>
                <input type="number" value={settingsForm.window_days} onChange={(e) => setSettingsForm((f) => ({ ...f, window_days: Number(e.target.value) }))} />
              </label>
              <label className="field">
                <span>New days</span>
                <input type="number" value={settingsForm.new_days} onChange={(e) => setSettingsForm((f) => ({ ...f, new_days: Number(e.target.value) }))} />
              </label>
              <label className="field">
                <span>New impressions threshold</span>
                <input type="number" value={settingsForm.new_impr} onChange={(e) => setSettingsForm((f) => ({ ...f, new_impr: Number(e.target.value) }))} />
              </label>
              <label className="field">
                <span>Zombie days</span>
                <input type="number" value={settingsForm.zombie_days} onChange={(e) => setSettingsForm((f) => ({ ...f, zombie_days: Number(e.target.value) }))} />
              </label>
              <label className="field">
                <span>Sticky days</span>
                <input type="number" value={settingsForm.sticky_days} onChange={(e) => setSettingsForm((f) => ({ ...f, sticky_days: Number(e.target.value) }))} />
              </label>
            </div>

            <div className="settings-section">
              <h3>Slot Map</h3>
              <p className="text-muted">Set from scan report. Slot 2 is always blocked.</p>
              <label className="field">
                <span>Season slot (0–4, not 2)</span>
                <input
                  type="number" min="0" max="4"
                  value={settingsForm.slot_map?.season ?? ''}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (v === 2) return;
                    setSettingsForm((f) => ({ ...f, slot_map: { ...f.slot_map, season: v } }));
                  }}
                />
              </label>
              <label className="field">
                <span>Performance slot (0–4, not 2)</span>
                <input
                  type="number" min="0" max="4"
                  value={settingsForm.slot_map?.performance ?? ''}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (v === 2) return;
                    setSettingsForm((f) => ({ ...f, slot_map: { ...f.slot_map, performance: v } }));
                  }}
                />
              </label>
            </div>

            <div className="settings-section">
              <h3>Push Settings</h3>
              <label className="field">
                <span>Daily cap (max 100)</span>
                <input type="number" min="1" max="100" value={settingsForm.daily_cap} onChange={(e) => setSettingsForm((f) => ({ ...f, daily_cap: Number(e.target.value) }))} />
              </label>
              <label className="field">
                <span>Feed label</span>
                <input value={settingsForm.feed_label || ''} onChange={(e) => setSettingsForm((f) => ({ ...f, feed_label: e.target.value }))} />
              </label>
              <label className="field">
                <span>Content language</span>
                <input value={settingsForm.content_language || ''} onChange={(e) => setSettingsForm((f) => ({ ...f, content_language: e.target.value }))} />
              </label>
              <label className="field">
                <span>Supplemental DS ID</span>
                <input value={settingsForm.supplemental_ds_id || ''} readOnly className="readonly" />
              </label>
              <div className="field-row">
                <label>
                  <input type="checkbox" checked={Boolean(settingsForm.paused)} onChange={(e) => setSettingsForm((f) => ({ ...f, paused: e.target.checked }))} />
                  &nbsp;Paused (kill switch)
                </label>
              </div>
            </div>
          </div>

          <div className="settings-footer">
            <button className="btn" disabled={settingsSaving} onClick={saveSettings}>
              {settingsSaving ? 'Saving…' : 'Save settings'}
            </button>
          </div>

          {settings?.supplemental_ds_id ? null : (
            <div className="ds-create">
              <h3>Supplemental Data Source</h3>
              <p>No supplemental source yet. After confirming the scan and setting primary_ds_id, create one.</p>
              <CreateDsButton store={STORE} settings={settings} onCreated={loadSettings} showToast={showToast} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CreateDsButton({ store, settings, onCreated, showToast }) {
  const [creating, setCreating] = useState(false);
  const [confirmed, setConfirmed] = useState('');

  async function create() {
    if (confirmed !== store) {
      showToast(`Type the store name exactly: "${store}"`, 4000);
      return;
    }
    setCreating(true);
    try {
      await api(`/api/labelizer/ds/create`, {
        method: 'POST',
        body: { store, confirm_store: confirmed },
      });
      showToast('Supplemental data source created.');
      onCreated();
    } catch (err) {
      showToast(err.message, 6000);
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="ds-create-form">
      <label className="field">
        <span>Type "{store}" to confirm</span>
        <input value={confirmed} onChange={(e) => setConfirmed(e.target.value)} />
      </label>
      <button className="btn" disabled={creating || confirmed !== store} onClick={create}>
        {creating ? 'Creating…' : 'Create MOAR Labels source'}
      </button>
    </div>
  );
}

function timeAgo(isoString) {
  if (!isoString) return '—';
  const ms = Date.now() - new Date(isoString).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}
