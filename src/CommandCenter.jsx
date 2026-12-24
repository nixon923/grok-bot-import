// R95 Command Center home: quick access → All stores → one equal card per store.
// Each card: 3 rows (money · ads · ROAS/POAS) and its Google campaigns one tap away,
// with the rule-book move and a budget change you can log. One DB-only request
// (/api/command/home, built on the /api/command/summary snapshots).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { fmtMoney, timeAgo } from './ads/format.js';
import { Banner, DatePill, Icon, Skeleton } from './ui.jsx';
import { RefreshButton, METRICS_REFRESHED } from './RefreshButton.jsx';
import { Flag, GoogleMark, ServerMark } from './brand.jsx';
import { hasNew, sectionSeenAt } from './route.js';

const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['3d', '3D'], ['7d', '7D'], ['14d', '14D'], ['30d', '30D'], ['mtd', 'MTD'], ['custom', 'Custom']];
const RANGE_IDS = RANGES.map(([id]) => id);
const QUICK = [
  ['picks', 'AI Picks', 'spark', '#picks'],
  ['imports', 'Import', 'radar', '#imports'],
  ['support', 'Customer Support', 'lines', '#support'],
  ['attribution', 'Attribution', 'chart', '#attribution'],
  ['pnl', 'P&L', 'lines', '#pnl'],
];
const MOVE_ORDER = ['hard_cut', 'trim', 'double', 'scale_hard', 'scale_steady', 'wait', 'hold', 'booster', 'no_data'];
const MOVE_LABEL = { hard_cut: 'Cut', trim: 'Trim', double: 'Double', scale_hard: 'Scale hard', scale_steady: 'Scale', wait: 'Wait', hold: 'Hold', booster: 'Booster', no_data: 'No data' };
const MOVE_TONE = { hard_cut: 'neg', trim: 'warn', double: 'pos', scale_hard: 'pos', scale_steady: 'pos', wait: 'neutral', hold: 'neutral', booster: 'muted', no_data: 'muted' };
const ACTIONABLE = new Set(['hard_cut', 'trim', 'double', 'scale_hard', 'scale_steady']);
const GOOGLE_ADS_URL = 'https://ads.google.com/aw/campaigns';

function readLs(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function writeLs(key, value) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

const fmtX = (v) => (v == null ? '—' : `${Number(v).toFixed(2)}x`);
const fmtR = (v) => (v == null ? '—' : Number(v).toFixed(2));
const fmtPct = (v) => (v == null ? '—' : `${(Number(v) * 100).toFixed(1)}%`);
// Rule-book bands: ≥2.5 scale · 1.9–2.5 hold · 1.5–1.9 trim zone · <1.5 below break-even.
export function roasBand(v) {
  if (v == null) return 'mut';
  if (v >= 2.5) return 'pos';
  if (v >= 1.9) return '';
  if (v >= 1.5) return 'warn';
  return 'neg';
}
// POAS: profit before ads ÷ ad spend. 1.00 = break-even.
export function poasBand(v) {
  if (v == null) return 'mut';
  if (v >= 1.3) return 'pos';
  if (v >= 1) return '';
  return 'neg';
}
// Whole units from 1,000 up keeps cards compact ($1,435 · £12,040); cents below.
const wholeFormats = new Map();
function money(v, cur) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  if (Math.abs(v) < 1000) return fmtMoney(v, cur);
  if (!wholeFormats.has(cur)) {
    wholeFormats.set(cur, new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol', maximumFractionDigits: 0, minimumFractionDigits: 0 }));
  }
  return wholeFormats.get(cur).format(Number(v));
}
// Daily budgets in the Ads account currency, whole units, explicit symbol (CA$200).
const budFormats = new Map();
function budget(v, cur) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  if (!budFormats.has(cur)) budFormats.set(cur, new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, currencyDisplay: 'symbol', maximumFractionDigits: 0 }));
  return budFormats.get(cur).format(Number(v));
}
/** The store's own clock ("9:14 pm"), so "Today" is never ambiguous across time zones. */
function localTime(tz) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date()).toLowerCase(); } catch { return ''; }
}
function storeToday(tz) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); } catch { return new Date().toISOString().slice(0, 10); }
}
function QuickTile({ id, label, icon, href, fresh }) {
  return (
    <a className="ch-tile" href={href} aria-label={fresh ? `${label}, new` : label} data-section={id}>
      <Icon name={icon} size={15} />
      <span>{label}</span>
      {fresh ? <i className="ux-dot ch-new" aria-hidden="true" /> : null}
    </a>
  );
}

const CPA_TITLE = 'CPA = ad spend ÷ orders. Blended CAC = ad spend ÷ new customers.';
const POAS_TITLE = 'POAS = profit before ad spend ÷ ad spend. 1.00 = break-even, above 1 = profit.';
const SHOP_TITLE = 'Shop app orders cost a Shop CAC each (P&L settings), counted as ad spend.';

/** One label · value row, like a Settings list. */
function Line({ label, value, sub, tone, title }) {
  return (
    <div className="ch-line" title={title}>
      <span className="k">{label}</span>
      {sub ? <span className="s">{sub}</span> : null}
      <b className={tone || ''}>{value}</b>
    </div>
  );
}

/** One ROAS/POAS row: label, then 1D · 3D · 7D (or the range). */
function RoasRow({ label, icon, w, band, title }) {
  const v = (x) => <b className={band(x)}>{fmtR(x)}</b>;
  return (
    <tr title={title}>
      <th scope="row">{icon}{label}</th>
      {!w ? <td colSpan={3}><b className="mut">—</b></td>
        : 'range' in w ? <td colSpan={3}>{v(w.range)}</td>
          : <><td>{v(w.d1)}</td><td>{v(w.d3)}</td><td>{v(w.d7)}</td></>}
    </tr>
  );
}

/**
 * The same layout for All stores and every store card:
 * the two numbers that matter (profit, revenue), a short list, then ROAS in rows.
 */
function Rows({ m, cur }) {
  const profitTone = m.profit < 0 ? 'neg' : m.profit > 0 ? 'pos' : '';
  const blended = m.roas && 'today' in m.roas ? { d1: m.roas.today, d3: m.roas.p3d, d7: m.roas.p7d } : { range: m.roas?.range };
  const range = 'range' in blended;
  const shop = m.shop_app_orders > 0 ? ` · ${m.shop_app_orders} Shop` : '';
  const spendSub = m.shop_ads > 0
    ? `incl. Shop ${money(m.shop_ads, cur)}`
    : (m.ad_cost > 0 ? `${fmtPct(m.ad_pct)} of revenue` : null);
  return (
    <div className="ch-body">
      <div className="ch-hero">
        <div>
          <small>Net Profit</small>
          <b className={profitTone}>{money(m.profit, cur)}</b>
          <span>{m.revenue_net > 0 ? `${fmtPct(m.margin_pct)} margin` : '\u00a0'}</span>
        </div>
        <div>
          <small>Revenue</small>
          <b>{money(m.revenue_net, cur)}</b>
          <span>{`${m.orders || 0} ${m.orders === 1 ? 'order' : 'orders'}${shop}`}</span>
        </div>
      </div>
      <div className="ch-list">
        <Line label="Ad Spend" value={money(m.ad_cost, cur)} sub={spendSub} title={m.shop_ads > 0 ? SHOP_TITLE : undefined} />
        <Line label="Refunds" value={money(m.refunds, cur)} sub={m.refunds > 0 ? fmtPct(m.refund_pct) : null} tone={m.refunds > 0 ? 'soft' : 'mut'} />
        <Line label="CPA" value={money(m.cpa, cur)} sub={m.blended_cac != null ? `CAC ${money(m.blended_cac, cur)}` : null} title={CPA_TITLE} />
      </div>
      <table className="ch-strip" aria-label="ROAS">
        <thead><tr><th scope="col"><span className="sr">Metric</span></th>{range ? <th colSpan={3}>Range</th> : <><th>1D</th><th>3D</th><th>7D</th></>}</tr></thead>
        <tbody>
          <RoasRow label="Blended" w={blended} band={roasBand} title="Blended ROAS: net revenue ÷ all ad spend (Google, Meta, Shop)" />
          <RoasRow label="Google" icon={<GoogleMark size={11} />} w={m.google_roas} band={roasBand} title="Google ROAS: as reported by Google Ads" />
          <RoasRow label="Server" icon={<ServerMark size={11} />} w={m.server_roas} band={roasBand} title="Server ROAS: our tracking (pixel + Shopify)" />
          <RoasRow label="POAS" w={m.poas} band={poasBand} title={POAS_TITLE} />
        </tbody>
      </table>
    </div>
  );
}

function Bridge({ t }) {
  const f = (v) => fmtMoney(v, 'USD'); // the bridge reconciles to the cent
  const rows = [
    ['Gross sales', t.gross], ['− Discounts', t.discounts], ['− Refunds', t.refunds], ['− Chargebacks', t.chargebacks],
    ['= Net revenue', t.revenue_net, true],
    [`− COGS${t.cogs_is_estimate ? ' (est.)' : ''}`, t.cogs], [`− Payment fees${t.fees_is_estimate ? ' (est.)' : ''}`, t.fees],
    ['− Google spend', t.google_spend], ['− Meta spend', t.meta_spend], ...(t.shop_ads ? [['− Shop ads (est.)', t.shop_ads]] : []),
    ['− Media buyer fee', t.mb_fee], ['− Chargeback fees', t.chargeback_fees],
    ['= Net profit (last sync)', t.profit, true],
    ...(t.live_revenue ? [['+ Orders since sync (revenue)', t.live_revenue], ['+ Their profit (est.)', t.live_profit]] : []),
  ];
  return (
    <dl className="cc-kv ch-bridge">
      {rows.map(([k, v, total]) => (
        <div key={k} className={total ? 'cc-total' : ''}><dt>{k}</dt><dd className={total && v < 0 ? 'cc-neg' : ''}>{f(v)}</dd></div>
      ))}
    </dl>
  );
}

function openAttribution(slug) {
  writeLs('at.store', slug);
  window.location.hash = '#attribution';
}

function MoveChip({ id, change, title }) {
  if (!id) return null;
  return (
    <span className={`ch-move ${MOVE_TONE[id] || 'muted'}`} title={title}>
      {MOVE_LABEL[id] || id}{change && change !== '0%' ? <em>{change}</em> : null}
    </span>
  );
}

/** Budget choices from the rule-book range: low · middle · high, whole units, no repeats. */
function presets(c) {
  const to = c.budget?.to;
  if (!to) return [];
  const [lo, hi] = to[0] <= to[1] ? to : [to[1], to[0]];
  return [...new Set([lo, (lo + hi) / 2, hi].map((v) => Math.round(v)))].filter((v) => v > 0);
}
function suggested(c) {
  const p = presets(c);
  return p.length ? String(p[Math.floor(p.length / 2)]) : '';
}
function deltaPct(from, to) {
  if (!(from > 0) || !Number.isFinite(to) || to <= 0) return null;
  return Math.round(((to - from) / from) * 100);
}

/**
 * One Google campaign. Read line: spend, budget, ROAS 1D · 3D · 7D and the move.
 * Act line (only when the rule book says change, or on Edit): the new budget with the
 * rule-book choices one tap away, the % change, then Log (or Apply → Confirm when live).
 */
function CampaignRow({ c, store, onLogged }) {
  const act = ACTIONABLE.has(c.move.id);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(() => suggested(c) || String(c.budget?.value ?? ''));
  const [state, setState] = useState(''); // '', 'confirm', 'saving', 'done', error text
  const [result, setResult] = useState(null);
  const live = Boolean(store.budget_writes);
  const cur = c.budget?.currency || 'CAD';
  const open = (editing || act) && state !== 'done';
  const to = Number(value);
  const from = c.budget?.value ?? null;
  const delta = deltaPct(from, to);
  const choices = presets(c);

  const apply = async () => {
    if (!Number.isFinite(to) || to <= 0) { setState('Enter a daily budget'); return; }
    if (live && state !== 'confirm') { setState('confirm'); return; } // second tap changes Google
    setState('saving');
    const note = `Command Center · ${MOVE_LABEL[c.move.id] || ''}`.trim();
    try {
      if (live) {
        setResult(await api('/api/command/budget', { method: 'POST', body: { store: store.slug, campaign_id: c.id, to_value: to, note } }));
      } else {
        await api('/api/pnl/desk/changes', {
          method: 'POST',
          body: {
            store: store.slug, date: storeToday(store.timezone), channel: 'google', kind: 'budget', campaign: c.name,
            from_value: from, to_value: to, note, author: 'desk',
          },
        });
        setResult(null);
      }
      setState('done'); setEditing(false); onLogged?.();
    } catch (e) { setState(e.message || 'Could not save'); }
  };
  const pick = (v) => { setValue(String(v)); if (state !== 'saving') setState(''); };
  const onInput = (e) => pick(e.target.value.replace(/[^\d.]/g, ''));
  const err = state && !['confirm', 'saving', 'done'].includes(state) ? state : '';

  return (
    <li className={`ch-camp${act ? ` act t-${MOVE_TONE[c.move.id]}` : ''}`}>
      <div className="top">
        <span className="nm" title={c.name}>{c.name}</span>
        <MoveChip id={c.move.id} change={c.move.change} title={c.move.reason} />
      </div>
      <div className="facts">
        <span><i>Spend</i>{budget(c.spend_d1, store.currency)}</span>
        <span><i>Budget</i>{c.budget ? `${budget(from, cur)}/day` : '—'}</span>
        <span className="roas" title="Google ROAS 1D · 3D · 7D">
          <b className={roasBand(c.roas.d1)}>{fmtR(c.roas.d1)}</b>
          <b className={roasBand(c.roas.d3)}>{fmtR(c.roas.d3)}</b>
          <b className={roasBand(c.roas.d7)}>{fmtR(c.roas.d7)}</b>
        </span>
      </div>
      {c.move.reason && (act || editing) && state !== 'done' ? <p className="why">{c.move.reason}</p> : null}

      {state === 'done' ? (
        <div className="done">
          <Icon name="check" size={12} />
          {live && result
            ? <span>Set in Google Ads · {budget(result.from_value, result.currency)} → <b>{budget(result.to_value, result.currency)}</b>/day</span>
            : <span>Logged <b>{budget(to, cur)}</b>/day · <a href={GOOGLE_ADS_URL} target="_blank" rel="noreferrer">Set it in Google Ads ↗</a></span>}
        </div>
      ) : open ? (
        <div className="act">
          <div className="set">
            <span className="from">{from != null ? budget(from, cur) : 'New'}</span>
            <span className="arr" aria-hidden="true">→</span>
            <label className="bud-in">
              <span>{cur}</span>
              <input inputMode="decimal" value={value} placeholder="0" onChange={onInput} aria-label={`New daily budget for ${c.name}`} />
              <span>/day</span>
            </label>
            {delta != null && delta !== 0 ? <span className={`dl ${delta > 0 ? 'up' : 'down'}`}>{delta > 0 ? '+' : ''}{delta}%</span> : null}
          </div>
          {choices.length > 1 ? (
            <div className="seg" role="group" aria-label="Rule-book budgets">
              {choices.map((v) => (
                <button key={v} type="button" className={Number(value) === v ? 'on' : ''} onClick={() => pick(v)}>{budget(v, cur)}</button>
              ))}
            </div>
          ) : null}
          <div className="go">
            {err ? <span className="err">{err}</span> : state === 'confirm'
              ? <span className="ask">Change it in Google Ads now?</span>
              : <span className="hint">{live ? 'Changes Google Ads' : 'Logs only'}</span>}
            {editing && !act && state !== 'confirm' ? <button type="button" className="ch-ghost" onClick={() => { setEditing(false); setState(''); }}>Cancel</button> : null}
            {state === 'confirm' ? <button type="button" className="ch-ghost" onClick={() => setState('')}>Cancel</button> : null}
            <button
              type="button"
              className={`ch-apply${state === 'confirm' ? ' live' : ''}`}
              disabled={state === 'saving' || !value}
              onClick={apply}
            >
              {state === 'saving' ? 'Saving…' : state === 'confirm' ? `Set ${budget(to, cur)}` : live ? 'Apply' : 'Log change'}
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="ch-ghost ch-editbtn" onClick={() => { setEditing(true); setValue(suggested(c) || String(from ?? '')); }}>Edit budget</button>
      )}
    </li>
  );
}

function StoreCard({ s, onLogged }) {
  const [open, setOpen] = useState(false);
  if (s.error) return <section className="ch-card ch-card-err"><header><b>{s.slug}</b></header><p>{s.error}</p></section>;
  const syncBad = s.sync?.status === 'stale' || s.sync?.status === 'error';
  const camps = s.campaigns || [];
  const act = camps.filter((c) => ACTIONABLE.has(c.move.id));
  const worst = MOVE_ORDER.find((k) => act.some((c) => c.move.id === k));
  return (
    <section className={`ch-card${open ? ' open' : ''}`}>
      <header>
        <Flag code={s.market} size={12} />
        <button type="button" className="ch-plain ch-store" onClick={() => openAttribution(s.slug)} title="Open attribution">{s.name}</button>
        {syncBad ? <i className={`ux-dot ch-sync ${s.sync.status}`} title={`Sync ${s.sync.status}${s.sync.last_ran_at ? ` · ${timeAgo(s.sync.last_ran_at)}` : ''}`} /> : null}
        <span className="ch-clock" title={`Store time · ${s.timezone}`}>{localTime(s.timezone)}</span>
      </header>
      <Rows m={s} cur={s.currency} />
      <button type="button" className={`ch-foot ${worst ? MOVE_TONE[worst] : 'calm'}`} aria-expanded={open} onClick={() => setOpen((v) => !v)} disabled={!camps.length}>
        <GoogleMark size={13} />
        <span className="n">{camps.length ? `${camps.length} ${camps.length === 1 ? 'campaign' : 'campaigns'}` : 'No campaigns spending'}</span>
        {camps.length ? <span className="state">{act.length ? `${act.length} to change` : 'All good'}</span> : null}
        {camps.length ? <span className={`sb-chev${open ? ' open' : ''}`}><Icon name="chevron-right" size={10} /></span> : null}
      </button>
      {open ? <ul className="ch-camps">{camps.map((c) => <CampaignRow key={c.id} c={c} store={s} onLogged={onLogged} />)}</ul> : null}
    </section>
  );
}

const RULE_ROWS = [
  ['scale_hard', '+50–100%/day', '3D ≥ 3.3 and 7D ≥ 2.5'],
  ['scale_steady', '+20–30% every 2–3 days', '3D 2.5–3.2 and 7D ≥ 2.4'],
  ['hold', 'collect profit', '3D 1.9–2.4 and 7D ≥ 2.0'],
  ['trim', '−25–30%', '3D < 1.8 and 7D < 2.0'],
  ['hard_cut', '−50% or kill', '3D < 1.5, or 7D < 1.2 after 5–7 days'],
  ['double', '+100%', 'Day spend < $150, day ROAS > 3.0, CPC ≤ $0.65 · twice in a row → double again'],
  ['wait', '0%', '3 days between changes unless outlier momentum'],
  ['booster', 'leave it', 'Under $10/day: too few clicks for ROAS rules'],
];

function RuleBook() {
  return (
    <details className="ch-rules">
      <summary>Rule book · campaign moves use Google ROAS</summary>
      <ul>
        {RULE_ROWS.map(([id, change, when]) => (
          <li key={id}><MoveChip id={id} /><span className="chg">{change}</span><span className="when">{when}</span></li>
        ))}
      </ul>
    </details>
  );
}

function SkeletonHome() {
  const body = (
    <div className="ch-body">
      <div className="ch-hero">{[0, 1].map((i) => <div key={i}><Skeleton w="45%" h={9} /><Skeleton w="70%" h={20} style={{ marginTop: 6 }} /></div>)}</div>
      <div className="ch-list">{[0, 1, 2].map((i) => <div key={i} className="ch-line"><Skeleton w="30%" h={10} /></div>)}</div>
    </div>
  );
  return (
    <>
      <section className="ch-all"><header><b>All stores</b></header>{body}</section>
      <div className="ch-grid">{[0, 1, 2, 3].map((i) => <section key={i} className="ch-card"><header><Skeleton w="40%" h={12} /></header>{body}</section>)}</div>
    </>
  );
}

export function CommandCenter() {
  const [range, setRange] = useState(() => {
    const v = readLs('cc.range', 'today');
    return RANGE_IDS.includes(v) && v !== 'custom' ? v : 'today';
  });
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [bridge, setBridge] = useState(false);
  const [, setTick] = useState(0);
  const seq = useRef(0);
  const lastLoad = useRef(0);
  const loadRef = useRef(null);

  // Previous data stays on screen while it reloads.
  const load = useCallback(async () => {
    const id = ++seq.current;
    const qs = new URLSearchParams();
    if (range === 'custom') {
      if (!from || !to) return;
      qs.set('from', from); qs.set('to', to);
    } else qs.set('range', range);
    setLoading(true);
    try {
      const res = await api(`/api/command/home?${qs}`);
      if (id !== seq.current) return;
      setData(res); setError(''); lastLoad.current = Date.now();
    } catch (e) {
      if (id === seq.current) setError(e.message || String(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [range, from, to]);
  loadRef.current = load;

  useEffect(() => { load(); }, [load]);

  // No auto-reload loop: labels tick; a stale tab re-reads on focus; any Refresh reloads.
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30000);
    const onVis = () => {
      if (!document.hidden && Date.now() - lastLoad.current > 5 * 60000) loadRef.current();
    };
    const onRefreshed = () => loadRef.current();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener(METRICS_REFRESHED, onRefreshed);
    return () => {
      clearInterval(iv);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener(METRICS_REFRESHED, onRefreshed);
    };
  }, []);

  const pickRange = (id) => {
    setRange(id);
    if (id !== 'custom') writeLs('cc.range', id);
  };

  const qa = data?.quick_access || {};
  const stores = data?.stores || [];

  return (
    <div className={`hub-page cc ch${loading && data ? ' cc-updating' : ''}`}>
      <div className="cc-toolbar">
        <div className="cc-tl">
          <DatePill
            value={range}
            presets={RANGES}
            onChange={pickRange}
            custom={{ from, to, onApply: (f, t) => { setFrom(f); setTo(t); setRange('custom'); } }}
          />
        </div>
        <div className="cc-tr">
          {/* R101: the one Refresh, shared by every metrics page; POSTs /api/metrics/refresh for all stores. */}
          <RefreshButton syncedAt={data?.synced_at} onDone={() => loadRef.current()} onError={setError} />
        </div>
      </div>
      {error ? <Banner kind="bad">{error}</Banner> : null}

      <div className="ch-quick" role="navigation" aria-label="Quick access">
        {QUICK.map(([id, label, icon, href]) => (
          <QuickTile key={id} id={id} label={label} icon={icon} href={href} fresh={hasNew(qa[id]?.latest_at, sectionSeenAt(id))} />
        ))}
      </div>

      {!data ? <SkeletonHome /> : (
        <>
          <section className="ch-all">
            <header>
              <b>All stores</b><span className="ch-cur">USD</span>
              <span className="ch-all-n">{stores.filter((s) => !s.error).length} stores</span>
              <button type="button" className="cc-link ch-bridge-btn" aria-expanded={bridge} onClick={() => setBridge((v) => !v)}>{bridge ? 'Hide profit bridge' : 'Profit bridge'}</button>
            </header>
            <Rows m={data.all} cur="USD" />
            {bridge && data.all.bridge ? <Bridge t={data.all.bridge} /> : null}
          </section>

          {stores.length ? (
            <div className="ch-grid" role="list" aria-label="Per store">{stores.map((s) => <StoreCard key={s.slug} s={s} onLogged={() => loadRef.current()} />)}</div>
          ) : <div className="cc-empty">No stores yet.</div>}
          <RuleBook />
        </>
      )}
    </div>
  );
}
