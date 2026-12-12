import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { Seg } from './Sheet.jsx';
import { fmtMoney, fmtInt, fmtRoas, roasTone, timeAgo } from './ads/format.js';

const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['3d', '3d'], ['7d', '7d'], ['14d', '14d'], ['30d', '30d'], ['mtd', 'MTD'], ['custom', 'Custom']];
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
  let text = '—';
  let cls = '';
  if (v != null) {
    if (type === 'money') text = fmtMoney(v, cur);
    else if (type === 'int') text = fmtInt(v);
    else { text = fmtRoas(v); cls = roasTone(v); }
  }
  return <td className={`at-num ${cls}`}>{text}</td>;
}

export function AttributionPage() {
  const [store, setStore] = useState(() => readLs('at.store', 'all'));
  const [model, setModel] = useState(() => readLs('at.model', 'last_paid'));
  const [currency, setCurrency] = useState(() => readLs('at.currency', 'native'));
  const [range, setRange] = useState('today');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState({ key: 'spend', dir: 'desc' });
  const [expanded, setExpanded] = useState(() => new Set());
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [, setTick] = useState(0);
  const seq = useRef(0);

  const load = useCallback(async (nocache = false) => {
    const qs = new URLSearchParams({ store, model, currency });
    if (range === 'custom') {
      if (!from || !to) return;
      qs.set('from', from); qs.set('to', to);
    } else qs.set('range', range);
    if (nocache) qs.set('nocache', '1');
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

  useEffect(() => { load(false); }, [load]);
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30000);
    return () => clearInterval(iv);
  }, []);

  const pick = (setter, key) => (v) => { setter(v); writeLs(key, v); };
  const single = store !== 'all';
  const cur = data?.currency || 'USD';
  const stores = data?.available_stores || [];
  const storeCur = stores.find((s) => s.slug === store)?.currency || 'Native';

  const q = search.trim().toLowerCase();
  const rows = useMemo(() => filterTree(data?.rows || [], q), [data, q]);

  const toggle = (key) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const expandAll = () => setExpanded(new Set(collectKeys(data?.rows || [])));
  const collapseAll = () => setExpanded(new Set());
  const sortBy = (key) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'name' ? 'asc' : 'desc' }));
  const arrow = (key) => (sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '');

  const out = [];
  const walk = (list, depth) => {
    const sorted = [...list].sort((a, b) => cmp(a, b, sort.key, sort.dir));
    for (const r of sorted) {
      const kids = r.children || [];
      const open = q ? kids.length > 0 : expanded.has(r.key);
      out.push(
        <tr key={r.key} className={`at-row at-l${depth}${r.unattributed ? ' at-dim' : ''}`}>
          <td className="at-name" style={{ '--lvl': depth }}>
            {kids.length ? (
              <button type="button" className="at-chev" onClick={() => toggle(r.key)} aria-label={open ? 'Collapse' : 'Expand'}>{open ? '▾' : '▸'}</button>
            ) : <span className="at-chev-sp" />}
            <span className="at-label" title={r.id ? `${r.name} (${r.id})` : r.name}>{r.name}</span>
            {r.level === 'campaign' && !single && r.store ? <span className="pill">{r.store}</span> : null}
            {r.unmatched ? <span className="pill" title="ID not found in synced ad data">unmatched</span> : null}
          </td>
          {COLS.map((c) => <Cell key={c[0]} col={c} row={r} cur={cur} />)}
        </tr>,
      );
      if (open && kids.length) walk(kids, depth + 1);
    }
  };
  walk(rows, 0);

  const t = data?.totals;
  const warns = data?.warnings || [];
  const excluded = data?.stores_excluded || [];

  return (
    <div className="hub-page at">
      <div className="at-bar">
        <Seg
          value={store}
          options={[['all', 'All Stores (USD)'], ...stores.map((s) => [s.slug, s.name])]}
          onChange={pick(setStore, 'at.store')}
          label="Store"
        />
        <div className="at-pills">
          {RANGES.map(([id, text]) => (
            <button key={id} type="button" className={`pill at-pill${range === id ? ' on' : ''}`} onClick={() => setRange(id)}>{text}</button>
          ))}
          {range === 'custom' ? (
            <>
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </>
          ) : null}
        </div>
        <Seg value={model} options={MODELS} onChange={pick(setModel, 'at.model')} label="Attribution model" />
        {single ? (
          <Seg value={currency} options={[['native', storeCur], ['USD', 'USD']]} onChange={pick(setCurrency, 'at.currency')} label="Currency" />
        ) : <span className="pill">USD</span>}
        <input className="at-search" type="search" placeholder="Search campaigns, ad sets, ads" value={search} onChange={(e) => setSearch(e.target.value)} />
        <button type="button" className="btn ghost" onClick={() => load(true)} disabled={loading}>Refresh</button>
        <button type="button" className="btn ghost" onClick={expandAll}>Expand all</button>
        <button type="button" className="btn ghost" onClick={collapseAll}>Collapse all</button>
        <span className="muted at-updated">{data ? `updated ${timeAgo(data.generated_at)}` : loading ? 'loading…' : ''}</span>
      </div>
      {error ? <div className="banner bad">{error}</div> : null}
      {warns.length || excluded.length ? (
        <div className="warn at-warn">
          {[...warns.map(warnText), ...excluded.map((e) => `${e.slug} excluded: ${WARN_TEXT[e.reason] || e.reason}`)].join(' · ')}
        </div>
      ) : null}
      <div className="at-scroll">
        <table className="at-table">
          <thead>
            <tr>
              <th className="at-name" onClick={() => sortBy('name')}>Name{arrow('name')}</th>
              {COLS.map(([key, label, , tip]) => (
                <th key={key} className="at-num" title={tip || undefined} onClick={() => sortBy(key)}>{label}{arrow(key)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {out}
            {data && !out.length ? (
              <tr><td className="at-empty" colSpan={COLS.length + 1}>No attributed activity in this range.</td></tr>
            ) : null}
          </tbody>
          {t ? (
            <tfoot>
              <tr className="at-totals">
                <td className="at-name">Totals</td>
                {COLS.map((c) => (
                  <Cell
                    key={c[0]}
                    col={c}
                    row={t}
                    cur={cur}
                  />
                ))}
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      <div className="muted at-foot" title="Google + Meta attributed ÷ total spend">Totals ROAS = Google + Meta attributed ÷ total spend</div>
    </div>
  );
}
