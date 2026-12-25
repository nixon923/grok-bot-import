// R80 / R101: Attribution. Triple Whale-style table: one channel at a time (or all),
// campaigns expand to ad sets and ads, pixel vs platform columns side by side,
// pick your own columns. A totals strip on top says the answer first.
// Reads saved rows only (the last answer paints at once); Refresh is the shared button.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { fmtMoney, fmtInt, fmtRoas } from './ads/format.js';
import { AlertStrip, Banner, Icon, RoasPill, Skeleton } from './ui.jsx';
import { Chip, RangeBar, RANGE_IDS, cacheGet, cachePut, roasBand } from './metricsUi.jsx';
import { RefreshButton, METRICS_REFRESHED } from './RefreshButton.jsx';
import { ChannelMark, GoogleMark, MetaMark, ServerMark } from './brand.jsx';
import { AdEditor, BudgetCell } from './AdControl.jsx';
import { useColumnWidth } from './useColumnWidth.js';

const MODELS = [['last_paid', 'Last Paid'], ['last_click', 'Last Click'], ['first_click', 'First Click']];

// [key, label, format, source, tip]. source: 'px' = our pixel (server attribution), 'ad' = the ad platform.
const COLS = [
  ['budget', 'Budget', 'budget', 'ad', 'Current budget in the ad account currency. Tap one to change it or pause the campaign.'],
  ['spend', 'Spend', 'money', 'ad', 'Ad spend reported by the platform'],
  ['server_roas', 'ROAS', 'roas', 'px', 'Pixel ROAS: attributed revenue (net of refunds) ÷ spend'],
  ['platform_roas', 'ROAS', 'roas2', 'ad', 'Platform ROAS: platform conversion value ÷ spend'],
  ['purchases', 'Purchases', 'int', 'px', 'Pixel purchases for the chosen attribution model'],
  ['platform_purchases', 'Purchases', 'count', 'ad', 'Purchases reported by the platform'],
  ['revenue', 'Revenue', 'money', 'px', 'Pixel attributed revenue, net of refunds'],
  ['platform_value', 'Conv. value', 'money', 'ad', 'Conversion value reported by the platform'],
  ['cpa', 'CPA', 'money', 'px', 'Spend ÷ pixel purchases'],
  ['atc', 'ATC', 'int', 'px', 'Add to carts (touch metric — does not change with the model)'],
  ['cost_atc', 'Cost ATC', 'money', 'px', 'Spend ÷ add to carts'],
  ['ic', 'IC', 'int', 'px', 'Checkouts started (touch metric)'],
  ['sessions', 'Sessions', 'int', 'px', 'Sessions (touch metric)'],
  ['refunds', 'Refunds', 'money', 'px', 'Refunds on attributed orders'],
  ['clicks', 'Clicks', 'int', 'ad', 'Clicks reported by the platform'],
  ['cpc', 'CPC', 'money', 'ad', 'Spend ÷ clicks'],
];
const COL_KEYS = COLS.map((c) => c[0]);
const DEFAULT_COLS = ['budget', 'spend', 'server_roas', 'platform_roas', 'purchases', 'platform_purchases', 'revenue', 'atc', 'cost_atc', 'cpa'];
const LEVEL_PLURAL = { channel: 'Channels', campaign: 'Campaigns', adset: 'Ad sets', ad: 'Ads' };
const SYNTH_TIP = 'Orders or spend that could not be matched to a campaign (for example a click-ID order without utm_campaign, or spend from days before the ad sync).';

const WARN_TEXT = {
  usd_fx_missing: 'USD rate missing → showing native',
  entity_fx_missing: 'Entity spend missing FX',
  first_click_backfill_pending: 'Some orders pre-date first-click tracking — first click falls back to last click until the backfill finishes',
  paid_orders_without_entities: 'Paid orders found but no synced ad data for that channel',
};

function readLs(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function writeLs(key, value) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}
function readCols() {
  try {
    const v = JSON.parse(localStorage.getItem('at.cols') || 'null');
    if (Array.isArray(v)) {
      const ok = v.filter((k) => COL_KEYS.includes(k));
      // R113: show the new Budget column once to people who had already picked their columns.
      if (ok.length && !localStorage.getItem('at.cols.budget')) {
        localStorage.setItem('at.cols.budget', '1');
        if (!ok.includes('budget')) ok.unshift('budget');
        localStorage.setItem('at.cols', JSON.stringify(ok));
      }
      if (ok.length) return ok;
    }
  } catch { /* ignore */ }
  return DEFAULT_COLS;
}

function warnText(w) {
  const i = w.lastIndexOf(':');
  const code = i >= 0 ? w.slice(i + 1) : w;
  const slug = i >= 0 ? w.slice(0, i) : '';
  const text = WARN_TEXT[code] || code;
  return slug ? `${slug}: ${text}` : text;
}

/** Display-only derived values (no new numbers on the server). */
function derive(r) {
  if (!r) return r;
  return { ...r, cost_atc: r.spend > 0 && r.atc > 0 ? Math.round((r.spend / r.atc) * 100) / 100 : null };
}

function cmp(a, b, key, dir) {
  if (!!a.unattributed !== !!b.unattributed) return a.unattributed ? 1 : -1; // (no campaign) / (unallocated) sink to the bottom
  const av = key === 'name' ? String(a.name || '').toLowerCase() : derive(a)[key];
  const bv = key === 'name' ? String(b.name || '').toLowerCase() : derive(b)[key];
  const an = av == null; const bn = bv == null;
  if (an && bn) return 0;
  if (an) return 1;
  if (bn) return -1;
  const r = av < bv ? -1 : av > bv ? 1 : 0;
  return dir === 'asc' ? r : -r;
}

function filterTree(rows, q) {
  if (!q) return rows;
  const out = [];
  for (const r of rows) {
    const kids = filterTree(r.children || [], q);
    const hit = String(r.name || '').toLowerCase().includes(q) || String(r.id || '').toLowerCase().includes(q);
    if (hit || kids.length) out.push({ ...r, children: hit && !kids.length ? [] : kids, _match: hit });
  }
  return out;
}

function collectKeys(rows, acc = []) {
  for (const r of rows) {
    if (r.children?.length) { acc.push(r.key); collectKeys(r.children, acc); }
  }
  return acc;
}

function fmtCount(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return Number.isInteger(n) ? fmtInt(n) : n.toFixed(2);
}

function Cell({ col, row, cur, onBudget }) {
  const [key, , type, src] = col;
  if (key === 'budget') return <BudgetCell row={row} onOpen={onBudget} />;
  const v = row[key];
  let content = '—';
  if (v != null) {
    if (type === 'money') content = fmtMoney(v, cur);
    else if (type === 'int') content = fmtInt(v);
    else if (type === 'count') content = fmtCount(v);
    else if (type === 'roas2') content = fmtRoas(v);
    else content = <RoasPill value={v} />;
  }
  return <td className={`at-num${key === 'server_roas' ? ' at-hl' : ''}${src === 'ad' ? ' at-plat' : ''}`}>{content}</td>;
}

/** "Google Ads" / "Meta Ads" / "Shop" → logo id. */
function chanId(name) {
  const n = String(name || '').toLowerCase();
  if (n.startsWith('google')) return 'google';
  if (n.startsWith('meta') || n.startsWith('facebook') || n.startsWith('instagram')) return 'meta';
  if (n === 'shop' || n.startsWith('shop ')) return 'shop';
  return '';
}

function SrcBadge({ src, chan }) {
  if (src === 'px') return <i className="at-src at-src-logo" title="Server (our tracking)"><ServerMark size={12} /></i>;
  const g = chan === 'Google Ads'; const m = chan === 'Meta Ads';
  if (g || m) return <i className="at-src at-src-logo" title={`Reported by ${chan}`}>{g ? <GoogleMark size={12} /> : <MetaMark size={12} />}</i>;
  return <i className="at-src at-src-logo atx-both" title="Reported by the ad platform (Google Ads, Meta)"><GoogleMark size={11} /><MetaMark size={11} /></i>;
}

function ColumnPicker({ cols, onChange, onClose }) {
  const ref = useRef(null);
  useEffect(() => {
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [onClose]);
  const toggle = (k) => {
    const next = cols.includes(k) ? cols.filter((c) => c !== k) : COL_KEYS.filter((c) => c === k || cols.includes(c));
    if (next.length) onChange(next);
  };
  const group = (src, title) => (
    <div className="at-pick-group">
      <div className="at-pick-title"><SrcBadge src={src} />{title}</div>
      {COLS.filter((c) => c[3] === src).map(([k, label, , , tip]) => (
        <label key={k} className="at-pick-row" title={tip}>
          <input type="checkbox" checked={cols.includes(k)} onChange={() => toggle(k)} />
          <span>{label}</span>
        </label>
      ))}
    </div>
  );
  return (
    <div className="at-pick" ref={ref} role="dialog" aria-label="Columns">
      {group('px', 'Pixel')}
      {group('ad', 'Platform')}
      <div className="at-pick-foot">
        <button type="button" className="at-pick-reset" onClick={() => onChange(DEFAULT_COLS)}>Reset to default</button>
      </div>
    </div>
  );
}

export function AttributionPage() {
  const [store, setStore] = useState(() => readLs('at.store', 'all'));
  const [model, setModel] = useState(() => readLs('at.model', 'last_paid'));
  const [currency, setCurrency] = useState(() => readLs('at.currency', 'native'));
  const [range, setRange] = useState(() => {
    const v = readLs('at.range', 'today');
    return RANGE_IDS.includes(v) && v !== 'custom' ? v : 'today';
  });
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const [chan, setChan] = useState(() => readLs('at.chan', 'all'));
  const [sort, setSort] = useState({ key: 'spend', dir: 'desc' });
  const [expanded, setExpanded] = useState(() => new Set());
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [colKeys, setColKeys] = useState(readCols);
  const [picker, setPicker] = useState(false);
  const [editing, setEditing] = useState(null); // { row, anchor }
  const nameCol = useColumnWidth('at.nameW');
  const seq = useRef(0);
  const loadRef = useRef(null);
  const cols = useMemo(() => COLS.filter((c) => colKeys.includes(c[0])), [colKeys]);

  // DB-only read: opening the page, changing range or store never calls an ad platform.
  // The last answer for the same view paints at once while the fresh one loads.
  const load = useCallback(async () => {
    const qs = new URLSearchParams({ store, model, currency });
    if (range === 'custom') {
      if (!from || !to) return;
      qs.set('from', from); qs.set('to', to);
    } else qs.set('range', range);
    const key = `at:${qs}`;
    const id = ++seq.current;
    const cached = cacheGet(key);
    if (cached) setData(cached);
    setLoading(true);
    try {
      const res = await api(`/api/attribution/table?${qs}`);
      if (id !== seq.current) return;
      setData(res); setError('');
      cachePut(key, res);
    } catch (e) {
      if (id === seq.current) setError(e.message || String(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [store, model, currency, range, from, to]);
  loadRef.current = load;
  // Any shared Refresh (any page or the bell) reloads this page.
  useEffect(() => {
    const on = () => loadRef.current?.();
    window.addEventListener(METRICS_REFRESHED, on);
    return () => window.removeEventListener(METRICS_REFRESHED, on);
  }, []);
  useEffect(() => { load(); }, [load]);

  const closeEditor = useCallback(() => setEditing(null), []);
  const setCols = (next) => { setColKeys(next); writeLs('at.cols', JSON.stringify(next)); };
  const pick = (setter, key) => (v) => { setter(v); writeLs(key, v); };
  const pickRange = (id) => { setRange(id); if (id !== 'custom') writeLs('at.range', id); };
  const single = store !== 'all';
  const cur = data?.currency || 'USD';
  const stores = data?.available_stores || [];
  const storeCur = stores.find((s) => s.slug === store)?.currency || 'Native';

  const channels = useMemo(() => {
    const seen = [];
    for (const r of data?.rows || []) if (r.channel_label && !seen.includes(r.channel_label)) seen.push(r.channel_label);
    return seen;
  }, [data]);
  const activeChan = chan === 'all' || !data || channels.includes(chan) ? chan : 'all';
  const chanRow = activeChan === 'all' ? null : (data?.rows || []).find((r) => r.channel_label === activeChan) || null;

  const q = search.trim().toLowerCase();
  // One channel picked → its campaigns are the top level (like Triple Whale).
  const baseRows = useMemo(() => (chanRow ? chanRow.children || [] : (data?.rows || [])), [data, chanRow]);
  const rows = useMemo(() => filterTree(baseRows, q), [baseRows, q]);

  const toggle = (key) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const allKeys = useMemo(() => collectKeys(baseRows), [baseRows]);
  const allOpen = allKeys.length > 0 && allKeys.every((k) => expanded.has(k));
  const toggleAll = () => setExpanded(allOpen ? new Set() : new Set(allKeys));
  const sortBy = (key) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'name' ? 'asc' : 'desc' }));
  const ariaSort = (key) => (sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
  const arrow = (key) => (sort.key === key ? (sort.dir === 'asc' ? '▲' : '▼') : '');

  const out = [];
  const walk = (list, depth) => {
    const sorted = [...list].sort((a, b) => cmp(a, b, sort.key, sort.dir));
    for (const r0 of sorted) {
      const r = derive(r0);
      const kids = r.children || [];
      const open = q ? kids.length > 0 : expanded.has(r.key);
      out.push(
        <tr key={r.key} className={`at-row at-l${depth}${chanRow ? ' at-flat' : ''}${r.unattributed ? ' at-dim' : ''}`} title={r.unattributed ? SYNTH_TIP : undefined}>
          <td className="at-name" style={{ '--lvl': depth }}>
            <div className="at-name-in">
              {kids.length ? (
                <button type="button" className={`at-chev${open ? ' open' : ''}`} onClick={() => toggle(r.key)} aria-expanded={open} aria-label={open ? 'Collapse' : 'Expand'}><Icon name="chevron-right" size={12} /></button>
              ) : <span className="at-chev-sp" />}
              {depth === 0 && !chanRow ? <span className="at-chan-mark"><ChannelMark id={chanId(r.name)} size={14} /></span> : null}
              <span className={`at-label${kids.length ? ' at-label-btn' : ''}`} title={r.id ? `${r.name} (${r.id})` : r.name} onClick={kids.length ? () => toggle(r.key) : undefined}>{r.name}</span>
              {r.level === 'campaign' && !single && r.store ? <span className="at-tag">{r.store}</span> : null}
              {r.unmatched ? <span className="at-tag" title="ID not found in synced ad data">unmatched</span> : null}
            </div>
          </td>
          {cols.map((c) => <Cell key={c[0]} col={c} row={r} cur={cur} onBudget={(row, anchor) => setEditing({ row, anchor })} />)}
        </tr>,
      );
      if (open && kids.length) walk(kids, depth + 1);
    }
  };
  walk(rows, 0);

  const foot = derive(chanRow || data?.totals);
  const topLevel = chanRow ? 'campaign' : 'channel';
  const footCount = baseRows.filter((r) => !r.unattributed).length;
  const footLabel = `(${footCount} ${footCount === 1 ? LEVEL_PLURAL[topLevel].replace(/s$/, '') : LEVEL_PLURAL[topLevel]})`;
  const warns = data?.warnings || [];
  const excluded = data?.stores_excluded || [];
  const issues = [...warns.map(warnText), ...excluded.map((e) => `${e.slug} excluded: ${WARN_TEXT[e.reason] || e.reason}`)];
  const first = !data && loading;

  const kpis = foot ? [
    ['Spend', fmtMoney(foot.spend ?? 0, cur), foot.clicks ? `${fmtInt(foot.clicks)} clicks · CPC ${foot.cpc != null ? fmtMoney(foot.cpc, cur) : '—'}` : null],
    ['Revenue', fmtMoney(foot.revenue ?? 0, cur), foot.refunds ? `${fmtMoney(foot.refunds, cur)} refunded` : 'our tracking'],
    ['ROAS', <Chip key="r" value={foot.server_roas} band={roasBand} />, 'our tracking'],
    ['Platform ROAS', foot.platform_roas != null ? fmtRoas(foot.platform_roas) : '—', foot.platform_value ? `${fmtMoney(foot.platform_value, cur)} reported` : 'reported by ads'],
    ['Purchases', fmtInt(foot.purchases ?? 0), foot.platform_purchases != null ? `${fmtCount(foot.platform_purchases)} reported by ads` : null],
    ['CPA', foot.cpa != null ? fmtMoney(foot.cpa, cur) : '—', 'spend ÷ purchases'],
  ] : null;

  return (
    <div className={`hub-page mx at atx${loading && data ? ' mx-updating' : ''}`}>
      <div className="mx-bar">
        <select className="ux-select atx-store" aria-label="Store" value={store} onChange={(e) => pick(setStore, 'at.store')(e.target.value)}>
          <option value="all">All stores (USD)</option>
          {stores.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
          {single && !stores.some((s) => s.slug === store) ? <option value={store}>{store}</option> : null}
        </select>
        <RangeBar
          value={range}
          onChange={pickRange}
          custom={{ from, to, onApply: (f, tt) => { setFrom(f); setTo(tt); setRange('custom'); } }}
        />
        {single ? (
          <div className="mx-seg" role="radiogroup" aria-label="Currency">
            {[['native', storeCur], ['USD', 'USD']].map(([id, text]) => (
              <button key={id} type="button" role="radio" aria-checked={currency === id} className={currency === id ? 'on' : ''} onClick={() => pick(setCurrency, 'at.currency')(id)}>{text}</button>
            ))}
          </div>
        ) : null}
        <span className="mx-grow" />
        {loading && data ? <span className="mx-dot" title="Updating" /> : null}
        <RefreshButton syncedAt={data?.synced_at} onDone={() => loadRef.current()} onError={setError} />
      </div>
      {error ? <Banner kind="bad">{error}</Banner> : null}

      <div className="atx-kpis" aria-label="Totals">
        {kpis ? kpis.map(([k, v, sub]) => (
          <div key={k} className="atx-kpi"><small>{k}</small><b>{v}</b><span>{sub || '\u00a0'}</span></div>
        )) : [0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="atx-kpi"><Skeleton w="40%" h={9} /><Skeleton w="65%" h={20} style={{ marginTop: 6 }} /></div>)}
      </div>

      <div className="mx-bar atx-tools">
        <div className="atx-tabs" role="tablist" aria-label="Channel">
          {['all', ...channels].map((c) => (
            <button key={c} type="button" role="tab" aria-selected={activeChan === c} className={activeChan === c ? 'on' : ''} onClick={() => pick(setChan, 'at.chan')(c)}>
              {c === 'all' ? null : <ChannelMark id={chanId(c)} size={13} />}
              <span>{c === 'all' ? 'All channels' : c}</span>
            </button>
          ))}
        </div>
        <span className="mx-grow" />
        <label className="atx-search">
          <Icon name="search" size={13} />
          <input type="search" aria-label="Search" placeholder="Search campaigns, ad sets, ads" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <label className="at-model" title="Attribution model for our tracking (server) columns">
          <i className="at-src at-src-logo" aria-hidden="true"><ServerMark size={12} /></i>
          <select className="ux-select" aria-label="Attribution model" value={model} onChange={(e) => pick(setModel, 'at.model')(e.target.value)}>
            {MODELS.map(([id, text]) => <option key={id} value={id}>{text}</option>)}
          </select>
        </label>
        <div className="at-pick-wrap">
          <button type="button" className={`at-cols-btn${picker ? ' on' : ''}`} aria-label="Columns" title="Columns" aria-expanded={picker} onClick={() => setPicker((v) => !v)}>
            <Icon name="lines" />
          </button>
          {picker ? <ColumnPicker cols={colKeys} onChange={setCols} onClose={() => setPicker(false)} /> : null}
        </div>
      </div>
      {data?.coverage_warning ? <div className="at-coverage" role="note">{data.coverage_warning}</div> : null}
      <AlertStrip issues={issues} />
      <div className="at-scroll at-table-wrap" ref={nameCol.box}>
        <table className="at-table">
          <thead>
            <tr>
              <th className="at-name" aria-sort={ariaSort('name')}>
                <button type="button" onClick={() => sortBy('name')}>{chanRow ? 'Campaign' : 'Channel'} {arrow('name')}</button>
                {allKeys.length ? <button type="button" className="at-toggle-all" onClick={toggleAll} title={allOpen ? 'Collapse all' : 'Expand all'} aria-label={allOpen ? 'Collapse all' : 'Expand all'}>{allOpen ? '−' : '+'}</button> : null}
                <span className="at-resize" {...nameCol.handle} />
              </th>
              {cols.map(([key, label, , src, tip]) => (
                <th key={key} className={`at-num${key === 'server_roas' ? ' at-hl' : ''}${src === 'ad' ? ' atx-plat' : ''}`} title={tip || undefined} aria-sort={ariaSort(key)}>
                  <button type="button" onClick={() => sortBy(key)}><SrcBadge src={src} chan={activeChan} />{label} {arrow(key)}</button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {first ? [0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
              <tr key={`sk${i}`}><td className="at-name"><Skeleton h={12} w="60%" /></td>{cols.map((c) => <td key={c[0]} className="at-num"><Skeleton h={12} w={48} style={{ marginLeft: 'auto' }} /></td>)}</tr>
            )) : out}
            {data && !out.length ? (
              <tr><td className="at-empty" colSpan={cols.length + 1}>No attributed activity in this range.</td></tr>
            ) : null}
          </tbody>
          {foot ? (
            <tfoot>
              <tr className="at-totals">
                <td className="at-name">Total {footLabel}</td>
                {cols.map((c) => <Cell key={c[0]} col={c} row={foot} cur={cur} />)}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      <div className="at-foot">
        <i className="at-src at-src-logo"><ServerMark size={12} /></i> our tracking (server) · <i className="at-src at-src-logo atx-both"><GoogleMark size={11} /><MetaMark size={11} /></i> reported by the ad platform
        {chanRow ? null : ' · Totals ROAS = Google + Meta attributed ÷ total spend'}
        {data?.match?.orders ? <span title="Google and Meta purchases where the exact campaign is known"> · {data.match.matched} of {data.match.orders} ad purchases matched to a campaign</span> : null}
      </div>
      {editing ? (
        <AdEditor
          key={editing.row.key}
          row={editing.row}
          anchor={editing.anchor}
          locked={data?.controls?.[editing.row.store]?.[editing.row.channel] || ''}
          onClose={closeEditor}
          onChanged={() => loadRef.current?.()}
        />
      ) : null}
    </div>
  );
}
