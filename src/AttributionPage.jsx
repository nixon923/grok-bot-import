import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { fmtMoney, fmtInt, fmtRoas, timeAgo } from './ads/format.js';
import { AlertStrip, Banner, DatePill, Icon, IconButton, RoasPill, Skeleton } from './ui.jsx';

const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['3d', '3D'], ['7d', '7D'], ['14d', '14D'], ['30d', '30D'], ['mtd', 'MTD'], ['custom', 'Custom']];
const RANGE_IDS = RANGES.map(([id]) => id);
const MODELS = [['last_paid', 'Last Paid'], ['last_click', 'Last Click'], ['first_click', 'First Click']];

const COLS = [
  ['spend', 'Spend', 'money', ''],
  ['clicks', 'Clicks', 'int', ''],
  ['cpc', 'CPC', 'money', ''],
  ['sessions', 'Sessions', 'int', 'Touch metric — does not change with the model'],
  ['atc', 'ATC', 'int', 'Touch metric — does not change with the model'],
  ['ic', 'IC', 'int', 'Touch metric — does not change with the model'],
  ['purchases', 'Purchases', 'int', ''],
  ['revenue', 'Revenue', 'money', 'Attributed revenue, net of refunds'],
  ['cpa', 'CPA', 'money', ''],
  ['server_roas', 'Server ROAS', 'roas', 'Attributed revenue (net of refunds) ÷ spend, from the attribution table — not the same source as Command Center\'s Google ROAS (click-id uploads)'],
  ['platform_roas', 'Platform ROAS', 'roas', 'Platform-reported conversion value ÷ spend'],
];
const DEFAULT_COLS = ['spend', 'purchases', 'revenue', 'server_roas', 'cpa'];
const SYNTH_TIP = 'Orders or spend that could not be matched to a campaign (for example a click-ID order without utm_campaign, or spend from days before the ad sync).';
const TIP = Object.fromEntries(COLS.map((c) => [c[0], c[3]]));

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

function warnText(w) {
  const i = w.lastIndexOf(':');
  const code = i >= 0 ? w.slice(i + 1) : w;
  const slug = i >= 0 ? w.slice(0, i) : '';
  const text = WARN_TEXT[code] || code;
  return slug ? `${slug}: ${text}` : text;
}

function cmp(a, b, key, dir) {
  if (!!a.unattributed !== !!b.unattributed) return a.unattributed ? 1 : -1; // (no campaign) / (unallocated) sink to the bottom
  const av = key === 'name' ? String(a.name || '').toLowerCase() : a[key];
  const bv = key === 'name' ? String(b.name || '').toLowerCase() : b[key];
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

function Cell({ col, row, cur }) {
  const [key, , type] = col;
  const v = row[key];
  let content = '—';
  if (v != null) {
    if (type === 'money') content = fmtMoney(v, cur);
    else if (type === 'int') content = fmtInt(v);
    else content = <RoasPill value={v} />;
  }
  return <td className="at-num">{content}</td>;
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
  const [chan, setChan] = useState('all');
  const [sort, setSort] = useState({ key: 'spend', dir: 'desc' });
  const [expanded, setExpanded] = useState(() => new Set());
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [more, setMore] = useState(() => readLs('at.more', '0') === '1');
  const [coolUntil, setCoolUntil] = useState(0);
  const [, setTick] = useState(0);
  const seq = useRef(0);
  const loadRef = useRef(null);
  const cols = useMemo(() => (more ? COLS : COLS.filter((c) => DEFAULT_COLS.includes(c[0]))), [more]);

  const load = useCallback(async () => {
    const qs = new URLSearchParams({ store, model, currency });
    if (range === 'custom') {
      if (!from || !to) return;
      qs.set('from', from); qs.set('to', to);
    } else qs.set('range', range);
    const id = ++seq.current;
    setLoading(true);
    try {
      const res = await api(`/api/attribution/table?${qs}`);
      if (id !== seq.current) return;
      setData(res); setError('');
    } catch (e) {
      if (id === seq.current) setError(e.message || String(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [store, model, currency, range, from, to]);
  loadRef.current = load;

  useEffect(() => { load(); }, [load]);
  const cooling = coolUntil > Date.now();
  useEffect(() => {
    if (!coolUntil) return undefined;
    const t = setTimeout(() => setCoolUntil(0), Math.max(0, coolUntil - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [coolUntil]);
  const refresh = async () => {
    if (cooling) return;
    setCoolUntil(Date.now() + 60000);
    try {
      const res = await api('/api/metrics/refresh', { method: 'POST', body: {} });
      if (res?.status === 'cooldown') setCoolUntil(Date.now() + (res.retry_after_sec || 60) * 1000);
      else setTimeout(() => loadRef.current(), 3000);
    } catch (e) {
      setError(`Refresh failed: ${e.message || e}`);
      setCoolUntil(0);
    }
  };
  const toggleMore = () => setMore((v) => { writeLs('at.more', v ? '0' : '1'); return !v; });
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30000);
    return () => clearInterval(iv);
  }, []);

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
  const activeChan = channels.includes(chan) ? chan : 'all';

  const q = search.trim().toLowerCase();
  const rows = useMemo(() => {
    const base = (data?.rows || []).filter((r) => activeChan === 'all' || r.channel_label === activeChan);
    return filterTree(base, q);
  }, [data, q, activeChan]);

  const toggle = (key) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const allKeys = useMemo(() => collectKeys(data?.rows || []), [data]);
  const allOpen = allKeys.length > 0 && allKeys.every((k) => expanded.has(k));
  const toggleAll = () => setExpanded(allOpen ? new Set() : new Set(allKeys));
  const sortBy = (key) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'name' ? 'asc' : 'desc' }));
  const ariaSort = (key) => (sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
  const arrow = (key) => (sort.key === key ? (sort.dir === 'asc' ? '▲' : '▼') : '');

  const out = [];
  const walk = (list, depth) => {
    const sorted = [...list].sort((a, b) => cmp(a, b, sort.key, sort.dir));
    for (const r of sorted) {
      const kids = r.children || [];
      const open = q ? kids.length > 0 : expanded.has(r.key);
      out.push(
        <tr key={r.key} className={`at-row at-l${depth}${r.unattributed ? ' at-dim' : ''}`} title={r.unattributed ? SYNTH_TIP : undefined}>
          <td className="at-name" style={{ '--lvl': depth }}>
            <div className="at-name-in">
              {kids.length ? (
                <button type="button" className={`at-chev${open ? ' open' : ''}`} onClick={() => toggle(r.key)} aria-expanded={open} aria-label={open ? 'Collapse' : 'Expand'}><Icon name="chevron-right" size={12} /></button>
              ) : <span className="at-chev-sp" />}
              <span className="at-label" title={r.id ? `${r.name} (${r.id})` : r.name}>{r.name}</span>
              {r.level === 'campaign' && !single && r.store ? <span className="at-tag">{r.store}</span> : null}
              {r.unmatched ? <span className="at-tag" title="ID not found in synced ad data">unmatched</span> : null}
            </div>
          </td>
          {cols.map((c) => <Cell key={c[0]} col={c} row={r} cur={cur} />)}
        </tr>,
      );
      if (open && kids.length) walk(kids, depth + 1);
    }
  };
  walk(rows, 0);

  const t = data?.totals;
  const warns = data?.warnings || [];
  const excluded = data?.stores_excluded || [];
  const issues = [...warns.map(warnText), ...excluded.map((e) => `${e.slug} excluded: ${WARN_TEXT[e.reason] || e.reason}`)];
  const first = !data && loading;

  return (
    <div className={`hub-page at${loading && data ? ' cc-updating' : ''}`}>
      <div className="at-bar">
        <DatePill
          value={range}
          presets={RANGES}
          onChange={pickRange}
          custom={{ from, to, onApply: (f, tt) => { setFrom(f); setTo(tt); setRange('custom'); } }}
        />
        <select className="ux-select" aria-label="Store" value={store} onChange={(e) => pick(setStore, 'at.store')(e.target.value)}>
          <option value="all">All stores (USD)</option>
          {stores.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
          {single && !stores.some((s) => s.slug === store) ? <option value={store}>{store}</option> : null}
        </select>
        <div className="ux-seg" role="radiogroup" aria-label="Attribution model">
          {MODELS.map(([id, text]) => (
            <button key={id} type="button" role="radio" aria-checked={model === id} className={model === id ? 'on' : ''} onClick={() => pick(setModel, 'at.model')(id)}>{text}</button>
          ))}
        </div>
        {single ? (
          <div className="ux-seg" role="radiogroup" aria-label="Currency">
            {[['native', storeCur], ['USD', 'USD']].map(([id, text]) => (
              <button key={id} type="button" role="radio" aria-checked={currency === id} className={currency === id ? 'on' : ''} onClick={() => pick(setCurrency, 'at.currency')(id)}>{text}</button>
            ))}
          </div>
        ) : <span className="ux-pill" style={{ cursor: 'default' }}>USD</span>}
        <span className="at-grow" />
        {loading && data ? <span className="cc-dot" title="updating" /> : null}
        <span className="at-updated">{cooling ? 'Refreshing…' : data ? (data.synced_at ? `Synced ${timeAgo(data.synced_at)}` : 'Not synced yet') : ''}</span>
        <IconButton icon="refresh" label={cooling ? 'Refreshing…' : 'Refresh'} busy={cooling} onClick={refresh} disabled={cooling} />
      </div>
      <div className="at-bar">
        <div className="at-chips" role="group" aria-label="Channel">
          {['all', ...channels].map((c) => (
            <button key={c} type="button" className={`at-chip${activeChan === c ? ' on' : ''}`} aria-pressed={activeChan === c} onClick={() => setChan(c)}>{c === 'all' ? 'All' : c}</button>
          ))}
        </div>
        <input className="ux-input at-search" type="search" aria-label="Search" placeholder="Search campaigns, ad sets, ads" value={search} onChange={(e) => setSearch(e.target.value)} />
        <button type="button" className="cc-link" onClick={toggleMore} aria-pressed={more}>{more ? 'Fewer columns' : 'More columns'}</button>
      </div>
      {error ? <Banner kind="bad">{error}</Banner> : null}
      {data?.coverage_warning ? <div className="at-coverage" role="note">{data.coverage_warning}</div> : null}
      <AlertStrip issues={issues} />
      {t ? (
        <div className="at-kpis">
          {[['spend', 'Spend'], ['revenue', 'Attributed revenue'], ['purchases', 'Purchases'], ['server_roas', 'Server ROAS'], ['cpa', 'CPA']].map(([k, label]) => {
            const v = t[k];
            let content = '—';
            if (v != null) {
              if (k === 'server_roas') content = <RoasPill value={v} />;
              else if (k === 'platform_roas') content = fmtRoas(v);
              else if (k === 'purchases') content = fmtInt(v);
              else content = fmtMoney(v, cur);
            }
            return (
              <div key={k} className="at-kpi" title={TIP[k] || undefined}>
                <span className="at-kpi-label">{label}</span>
                <b className="at-kpi-value">{content}</b>
                {k === 'server_roas' && t.platform_roas != null ? <small className="at-kpi-sub">Platform {fmtRoas(t.platform_roas)}</small> : null}
              </div>
            );
          })}
        </div>
      ) : null}
      <div className="at-scroll at-table-wrap">
        <table className="at-table">
          <thead>
            <tr>
              <th className="at-name" aria-sort={ariaSort('name')}>
                <button type="button" onClick={() => sortBy('name')}>Name {arrow('name')}</button>
                {allKeys.length ? <button type="button" className="at-toggle-all" onClick={toggleAll} title={allOpen ? 'Collapse all' : 'Expand all'} aria-label={allOpen ? 'Collapse all' : 'Expand all'}>{allOpen ? '−' : '+'}</button> : null}
              </th>
              {cols.map(([key, label, , tip]) => (
                <th key={key} className="at-num" title={tip || undefined} aria-sort={ariaSort(key)}><button type="button" onClick={() => sortBy(key)}>{label} {arrow(key)}</button></th>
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
          {t ? (
            <tfoot>
              <tr className="at-totals">
                <td className="at-name">{activeChan === 'all' ? 'Totals' : 'Totals · all channels'}</td>
                {cols.map((c) => <Cell key={c[0]} col={c} row={t} cur={cur} />)}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      <div className="at-foot" title="Google + Meta attributed ÷ total spend">Totals ROAS = Google + Meta attributed ÷ total spend</div>
    </div>
  );
}
