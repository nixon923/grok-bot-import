// R95 Command Center home: quick access → All stores → one equal card per store.
// All stores: four headline numbers, revenue mix by store, ROAS by window.
// Each card: profit and revenue, three facts, ROAS/POAS by window and its Google
// campaigns one tap away, with the rule-book move and a budget change you can log.
// One DB-only request (/api/command/home, built on the /api/command/summary snapshots);
// the last answer paints at once while it reloads.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { fmtMoney, timeAgo } from './ads/format.js';
import { Banner, Icon, Skeleton } from './ui.jsx';
import { Chip, ClockLabel, RangeBar, RANGE_IDS, StoreTime, cacheGet, cachePut, reportDay, roasBand, poasBand } from './metricsUi.jsx';
import { RefreshButton, METRICS_REFRESHED } from './RefreshButton.jsx';
import { Flag, GoogleMark, ServerMark } from './brand.jsx';
import { hasNew, sectionSeenAt } from './route.js';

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
export { roasBand, poasBand }; // rule-book colour bands (metricsUi.jsx)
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
/** The store's own clock ("9:14 pm"). Only a clock: the numbers use the reporting day. */
function localTime(tz) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date()).toLowerCase(); } catch { return ''; }
}
function QuickTile({ id, label, icon, href, fresh }) {
  return (
    <a className="cx-tile" href={href} aria-label={fresh ? `${label}, new` : label} data-section={id}>
      <Icon name={icon} size={14} />
      <span>{label}</span>
      {fresh ? <i className="cx-new" aria-hidden="true" /> : null}
    </a>
  );
}

const CPA_TITLE = 'CPA = ad spend ÷ orders. Blended CAC = ad spend ÷ new customers.';
const POAS_TITLE = 'POAS = profit before ad spend ÷ ad spend. 1.00 = break-even, above 1 = profit.';
const CPC_TITLE = 'Average CPC = Google spend ÷ Google clicks, for the selected dates.';
const SHOP_TITLE = 'Shop app orders cost a Shop CAC each (P&L settings), counted as ad spend.';
const RANGE_NAME = { today: 'today', yesterday: 'yesterday', '3d': 'last 3 days', '7d': 'last 7 days', '14d': 'last 14 days', '30d': 'last 30 days', mtd: 'month to date', custom: 'custom range' };

/** Blended ROAS for the headline: today's (day mode) or the range's. */
function headlineRoas(m) {
  if (!m.roas) return null;
  return 'today' in m.roas ? m.roas.today : m.roas.range;
}

/** One headline number. */
function Kpi({ label, value, sub, tone, title, big }) {
  return (
    <div className={`cx-kpi${big ? ' big' : ''}`} title={title}>
      <small>{label}</small>
      <b className={tone || ''}>{value}</b>
      <span>{sub || '\u00a0'}</span>
    </div>
  );
}

/** One ROAS/POAS row: label, then 1D · 3D · 7D (or the range). */
function RoasRow({ label, icon, w, band, title }) {
  const c = (x) => <Chip value={x} band={band} />;
  return (
    <tr title={title}>
      <th scope="row">{icon}{label}</th>
      {!w ? <td colSpan={3}><Chip value={null} band={band} /></td>
        : 'range' in w ? <td colSpan={3}>{c(w.range)}</td>
          : <><td>{c(w.d1)}</td><td>{c(w.d3)}</td><td>{c(w.d7)}</td></>}
    </tr>
  );
}

/** Blended · Google · Server · POAS, by day window (or the range). */
function RoasTable({ m }) {
  const blended = m.roas && 'today' in m.roas ? { d1: m.roas.today, d3: m.roas.p3d, d7: m.roas.p7d } : { range: m.roas?.range };
  const range = 'range' in blended;
  return (
    <table className="cx-roas" aria-label="ROAS">
      <thead><tr><th scope="col"><span className="sr">Metric</span></th>{range ? <th colSpan={3}>Range</th> : <><th>1D</th><th>3D</th><th>7D</th></>}</tr></thead>
      <tbody>
        <RoasRow label="Blended" w={blended} band={roasBand} title="Blended ROAS: net revenue ÷ all ad spend (Google, Meta, Shop)" />
        <RoasRow label="Google" icon={<GoogleMark size={11} />} w={m.google_roas} band={roasBand} title="Google ROAS: as reported by Google Ads" />
        <RoasRow label="Server" icon={<ServerMark size={11} />} w={m.server_roas} band={roasBand} title="Server ROAS: our tracking (pixel + Shopify)" />
        <RoasRow label="POAS" w={m.poas} band={poasBand} title={POAS_TITLE} />
      </tbody>
    </table>
  );
}

function orderText(m) {
  const n = m.orders || 0;
  const shop = m.shop_app_orders > 0 ? ` · ${m.shop_app_orders} Shop` : '';
  return `${n} ${n === 1 ? 'order' : 'orders'}${shop}`;
}

function spendSub(m, cur) {
  if (m.shop_ads > 0) return `incl. Shop ${money(m.shop_ads, cur)}`;
  return m.ad_cost > 0 && m.revenue_net > 0 ? `${fmtPct(m.ad_pct)} of revenue` : null;
}

/** Revenue split by store (USD): who is carrying the day. */
function StoreMix({ stores }) {
  const rows = stores
    .filter((s) => !s.error)
    .map((s) => ({ s, usd: (s.revenue_net || 0) * (s.currency === 'USD' ? 1 : (s.fx_usd || 0)) }))
    .filter((r) => r.usd > 0)
    .sort((a, b) => b.usd - a.usd);
  const total = rows.reduce((t, r) => t + r.usd, 0);
  if (!(total > 0)) return <div className="cx-mix empty">No sales yet</div>;
  return (
    <div className="cx-mix" aria-label="Revenue by store">
      <div className="cx-mix-bar">
        {rows.map((r, i) => <i key={r.s.slug} className={`m${i % 5}`} style={{ flexGrow: r.usd }} title={`${r.s.name}: ${money(r.usd, 'USD')}`} />)}
      </div>
      <ul>
        {rows.map((r, i) => (
          <li key={r.s.slug}>
            <i className={`m${i % 5}`} aria-hidden="true" />
            <span className="nm">{r.s.name}</span>
            <b>{money(r.usd, 'USD')}</b>
            <span className="pc">{Math.round((r.usd / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** All stores: four headline numbers, the mix, the small print and ROAS by window. */
function AllStores({ m, stores, range, bridge, onBridge }) {
  const cur = 'USD';
  const r = headlineRoas(m);
  const aov = m.orders > 0 ? m.revenue_net / m.orders : null;
  return (
    <section className="cx-all" aria-label="All stores">
      <header className="cx-head">
        <h2>All stores</h2>
        <span className="cx-tag">USD</span>
        <span className="cx-meta">{stores.filter((s) => !s.error).length} stores · {RANGE_NAME[range] || range}</span>
        <button type="button" className="cx-link" aria-expanded={bridge} onClick={onBridge}>{bridge ? 'Hide profit bridge' : 'Profit bridge'}</button>
      </header>
      <div className="cx-kpis">
        <Kpi big label="Net Profit" value={money(m.profit, cur)} tone={m.profit < 0 ? 'neg' : m.profit > 0 ? 'pos' : ''} sub={m.revenue_net > 0 ? `${fmtPct(m.margin_pct)} margin` : null} />
        <Kpi big label="Revenue" value={money(m.revenue_net, cur)} sub={`${orderText(m)}${aov ? ` · AOV ${money(aov, cur)}` : ''}`} />
        <Kpi big label="Ad Spend" value={money(m.ad_cost, cur)} sub={spendSub(m, cur)} title={m.shop_ads > 0 ? SHOP_TITLE : undefined} />
        <Kpi big label="Blended ROAS" value={fmtX(r)} tone={roasBand(r) === 'mut' ? '' : roasBand(r)} sub={m.poas ? `POAS ${fmtR(m.poas.d1 ?? m.poas.range)}` : null} title="Net revenue ÷ all ad spend" />
      </div>
      <div className="cx-split">
        <div className="cx-left">
          <StoreMix stores={stores} />
          <div className="cx-facts">
            <div><small>Refunds</small><b className={m.refunds > 0 ? '' : 'mut'}>{money(m.refunds, cur)}</b>{m.refunds > 0 ? <span>{fmtPct(m.refund_pct)}</span> : null}</div>
            <div title={CPA_TITLE}><small>CPA</small><b>{money(m.cpa, cur)}</b></div>
            <div title={CPA_TITLE}><small>Blended CAC</small><b>{money(m.blended_cac, cur)}</b></div>
            <div title={CPC_TITLE}><small>Avg CPC</small><b className={m.avg_cpc == null ? 'mut' : ''}>{money(m.avg_cpc, cur)}</b></div>
          </div>
        </div>
        <RoasTable m={m} />
      </div>
      {bridge && m.bridge ? <Bridge t={m.bridge} /> : null}
    </section>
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
    <dl className="cx-bridge">
      {rows.map(([k, v, total]) => (
        <div key={k} className={total ? 'tot' : ''}><dt>{k}</dt><dd className={total && v < 0 ? 'neg' : ''}>{f(v)}</dd></div>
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
            store: store.slug, date: reportDay(), channel: 'google', kind: 'budget', campaign: c.name,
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
        <span className="roas" title="Server ROAS 1D · 3D · 7D">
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
  if (s.error) return <section className="cx-card err"><header><b className="cx-store">{s.slug}</b></header><p>{s.error}</p></section>;
  const cur = s.currency;
  const syncBad = s.sync?.status === 'stale' || s.sync?.status === 'error';
  const camps = s.campaigns || [];
  const act = camps.filter((c) => ACTIONABLE.has(c.move.id));
  const worst = MOVE_ORDER.find((k) => act.some((c) => c.move.id === k));
  const profitTone = s.profit < 0 ? 'neg' : s.profit > 0 ? 'pos' : '';
  return (
    <section className={`cx-card${open ? ' open' : ''}${s.inactive ? ' quiet' : ''}`} role="listitem">
      <header>
        <Flag code={s.market} size={13} />
        <button type="button" className="cx-store" onClick={() => openAttribution(s.slug)} title="Open attribution">{s.name}</button>
        {syncBad ? <i className={`cx-sync ${s.sync.status}`} title={`Sync ${s.sync.status}${s.sync.last_ran_at ? ` · ${timeAgo(s.sync.last_ran_at)}` : ''}`} /> : null}
        {s.live_orders > 0 ? <span className="cx-live" title="Paid orders since the last Shopify read, counted live">+{s.live_orders} live</span> : null}
        <span className="cx-clock" title={`Local time in ${s.timezone}`}>{localTime(s.timezone)}</span>
      </header>
      <div className="cx-card-hero">
        <Kpi label="Net Profit" value={money(s.profit, cur)} tone={profitTone} sub={s.revenue_net > 0 ? `${fmtPct(s.margin_pct)} margin` : null} />
        <Kpi label="Revenue" value={money(s.revenue_net, cur)} sub={orderText(s)} />
      </div>
      <div className="cx-stats">
        <div title={s.shop_ads > 0 ? SHOP_TITLE : undefined}><small>Ad Spend</small><b>{money(s.ad_cost, cur)}</b><span>{spendSub(s, cur) || '\u00a0'}</span></div>
        <div title={CPA_TITLE}><small>CPA</small><b>{money(s.cpa, cur)}</b><span>{s.blended_cac != null ? `CAC ${money(s.blended_cac, cur)}` : '\u00a0'}</span></div>
        <div><small>Refunds</small><b className={s.refunds > 0 ? '' : 'mut'}>{money(s.refunds, cur)}</b><span>{s.refunds > 0 ? fmtPct(s.refund_pct) : '\u00a0'}</span></div>
        <div title={CPC_TITLE}><small>Avg CPC</small><b className={s.avg_cpc == null ? 'mut' : ''}>{money(s.avg_cpc, cur)}</b><span>{s.avg_cpc_usd != null && cur !== 'USD' ? money(s.avg_cpc_usd, 'USD') : s.google_clicks > 0 ? `${s.google_clicks.toLocaleString('en-US')} clicks` : '\u00a0'}</span></div>
      </div>
      <RoasTable m={s} />
      <button type="button" className={`cx-foot ${worst ? MOVE_TONE[worst] : 'calm'}`} aria-expanded={open} onClick={() => setOpen((v) => !v)} disabled={!camps.length}>
        <GoogleMark size={13} />
        <span className="n">{camps.length ? `${camps.length} ${camps.length === 1 ? 'campaign' : 'campaigns'}` : 'No campaigns spending'}</span>
        {camps.length ? <span className="state">{act.length ? `${act.length} to change` : 'All good'}</span> : null}
        {camps.length ? <span className={`cx-chev${open ? ' open' : ''}`}><Icon name="chevron-right" size={10} /></span> : null}
      </button>
      {open ? <ul className="ch-camps cx-camps">{camps.map((c) => <CampaignRow key={c.id} c={c} store={s} onLogged={onLogged} />)}</ul> : null}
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
      <summary>Rule book · moves use Server ROAS</summary>
      <ul>
        {RULE_ROWS.map(([id, change, when]) => (
          <li key={id}><MoveChip id={id} /><span className="chg">{change}</span><span className="when">{when}</span></li>
        ))}
      </ul>
    </details>
  );
}

function SkeletonHome() {
  const kpi = (i) => <div key={i} className="cx-kpi"><Skeleton w="40%" h={9} /><Skeleton w="70%" h={22} style={{ marginTop: 8 }} /><Skeleton w="50%" h={9} style={{ marginTop: 8 }} /></div>;
  return (
    <>
      <section className="cx-all"><header className="cx-head"><h2>All stores</h2></header><div className="cx-kpis">{[0, 1, 2, 3].map(kpi)}</div></section>
      <div className="cx-label">Per store</div>
      <div className="cx-grid">{[0, 1, 2].map((i) => <section key={i} className="cx-card"><header><Skeleton w="45%" h={12} /></header><div className="cx-card-hero">{[0, 1].map(kpi)}</div></section>)}</div>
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
  const [storeTime, setStoreTime] = useState(''); // '' = the reporting clock; a slug = that store in its own time
  const dates = range === 'custom' ? (from && to ? `from=${from}&to=${to}` : '') : `range=${range}`;
  const query = dates && storeTime ? `${dates}&clock=store&stores=${encodeURIComponent(storeTime)}` : dates;
  const [data, setData] = useState(() => (query ? cacheGet(`cc:${query}`) : null));
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [bridge, setBridge] = useState(false);
  const [, setTick] = useState(0);
  const seq = useRef(0);
  const lastLoad = useRef(0);
  const loadRef = useRef(null);

  // Last answer for this range paints at once; the fresh one replaces it.
  const load = useCallback(async () => {
    if (!query) return;
    const id = ++seq.current;
    const cached = storeTime ? null : cacheGet(`cc:${query}`);
    if (cached) setData(cached);
    setLoading(true);
    try {
      const res = await api(`/api/command/home?${query}`);
      if (id !== seq.current) return;
      setData(res); setError(''); lastLoad.current = Date.now();
      if (!storeTime) cachePut(`cc:${query}`, res);
    } catch (e) {
      if (id === seq.current) setError(e.message || String(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [query, storeTime]);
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
  const available = data?.available_stores || [];

  return (
    <div className={`hub-page mx cx${loading && data ? ' mx-updating' : ''}`}>
      <div className="mx-bar">
        <RangeBar
          value={range}
          onChange={pickRange}
          custom={{ from, to, onApply: (f, t) => { setFrom(f); setTo(t); setRange('custom'); } }}
        />
        <ClockLabel clock={data?.clock} />
        <StoreTime on={Boolean(storeTime)} onChange={(on) => setStoreTime(on ? (available[0]?.slug || '') : '')} />
        {storeTime && available.length > 1 ? (
          <select className="ux-select mx-time-store" aria-label="Store time: store" value={storeTime} onChange={(e) => setStoreTime(e.target.value)}>
            {available.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
          </select>
        ) : null}
        <span className="mx-grow" />
        {loading && data ? <span className="mx-dot" title="Updating" /> : null}
        {/* R101: the one Refresh, shared by every metrics page; POSTs /api/metrics/refresh for all stores. */}
        <RefreshButton syncedAt={data?.synced_at} onDone={() => loadRef.current()} onError={setError} />
      </div>
      {error ? <Banner kind="bad">{error}</Banner> : null}

      <div className="cx-quick" role="navigation" aria-label="Quick access">
        {QUICK.map(([id, label, icon, href]) => (
          <QuickTile key={id} id={id} label={label} icon={icon} href={href} fresh={hasNew(qa[id]?.latest_at, sectionSeenAt(id))} />
        ))}
      </div>

      {!data ? <SkeletonHome /> : (
        <>
          <AllStores m={data.all} stores={stores} range={range} bridge={bridge} onBridge={() => setBridge((v) => !v)} />
          <div className="cx-label">Per store</div>
          {stores.length ? (
            <div className="cx-grid" role="list" aria-label="Per store">{stores.map((s) => <StoreCard key={s.slug} s={s} onLogged={() => loadRef.current()} />)}</div>
          ) : <div className="cx-empty">No stores yet.</div>}
          <RuleBook />
        </>
      )}
    </div>
  );
}
