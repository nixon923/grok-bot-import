import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { CAT, day, Icon, minutesLabel, moneyMap, pct, Thumb } from './ui.jsx';

// Summary: how support is going, why people write, and which products cause the trouble.
// One series per chart, one colour; every number is also in a table.

function Tile({ label, value, hint, tone }) {
  return (
    <div className={`sx-tile ${tone ? `sx-tile-${tone}` : ''}`} title={hint}>
      <span>{label}</span>
      <b>{value}</b>
      {hint ? <small>{hint}</small> : null}
    </div>
  );
}

function DailyChart({ series }) {
  const [hover, setHover] = useState(null);
  const [table, setTable] = useState(false);
  if (!series?.length) return null;
  const max = Math.max(1, ...series.map((d) => d.tickets));
  const total = series.reduce((sum, d) => sum + d.tickets, 0);
  const ticks = [0, Math.floor((series.length - 1) / 2), series.length - 1];
  return (
    <section className="sx-block sx-chart-block" aria-label="Tickets per day">
      <div className="sx-block-head">
        <h3><Icon name="chart" size={14} /> New tickets per day</h3>
        <span className="sx-meta">{total} in {series.length} days</span>
        <div className="sx-block-tools"><button type="button" className={`sx-btn sx-btn-quiet ${table ? 'sx-on' : ''}`} onClick={() => setTable((v) => !v)}>{table ? 'Chart' : 'Table'}</button></div>
      </div>
      {table ? (
        <div className="sx-table-wrap">
          <table className="sx-table"><thead><tr><th>Day</th><th className="sx-num">Tickets</th></tr></thead>
            <tbody>{[...series].reverse().map((d) => <tr key={d.day}><td>{day(`${d.day}T12:00:00Z`)}</td><td className="sx-num">{d.tickets}</td></tr>)}</tbody>
          </table>
        </div>
      ) : (
        <div className="sx-chart">
          <div className="sx-chart-y" aria-hidden="true"><span>{max}</span><span>0</span></div>
          <div className="sx-chart-plot" onPointerLeave={() => setHover(null)}>
            <i className="sx-chart-grid" style={{ bottom: '100%' }} />
            <i className="sx-chart-grid" style={{ bottom: '50%' }} />
            <div className="sx-bars" style={{ gridTemplateColumns: `repeat(${series.length}, minmax(0, 1fr))` }}>
              {series.map((d, index) => (
                <button type="button" key={d.day} className={`sx-bar ${hover === index ? 'sx-bar-on' : ''}`} aria-label={`${day(`${d.day}T12:00:00Z`)}: ${d.tickets} tickets`}
                  onPointerEnter={() => setHover(index)} onFocus={() => setHover(index)} onBlur={() => setHover(null)}>
                  <i style={{ height: d.tickets ? `max(3px, ${(d.tickets / max) * 100}%)` : 0 }} />
                </button>
              ))}
            </div>
            {hover !== null ? (
              <div className="sx-tip" style={{ left: `${((hover + 0.5) / series.length) * 100}%` }} role="status">
                <b>{series[hover].tickets}</b><span>{day(`${series[hover].day}T12:00:00Z`)}</span>
              </div>
            ) : null}
          </div>
          <div className="sx-chart-x" aria-hidden="true">
            {ticks.map((i) => <span key={i} style={{ left: `${((i + 0.5) / series.length) * 100}%` }}>{day(`${series[i].day}T12:00:00Z`)}</span>)}
          </div>
        </div>
      )}
    </section>
  );
}

function BarList({ title, icon, rows, empty }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <section className="sx-block">
      <div className="sx-block-head"><h3><Icon name={icon} size={14} /> {title}</h3></div>
      {!rows.length ? <p className="sx-dim">{empty}</p> : (
        <ul className="sx-barlist">
          {rows.map((r) => (
            <li key={r.key}>
              <span className="sx-barlist-label">{r.label}</span>
              <span className="sx-barlist-track"><i style={{ width: `${(r.count / max) * 100}%` }} /></span>
              <b>{r.count}</b>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function topCategory(byCategory) {
  const entries = Object.entries(byCategory || {}).sort((a, b) => b[1] - a[1]);
  return entries[0]?.[0] || null;
}

function ProductTable({ products }) {
  const [watchOnly, setWatchOnly] = useState(false);
  const rows = watchOnly ? products.filter((p) => p.watch) : products;
  const watchCount = products.filter((p) => p.watch).length;
  return (
    <section className="sx-block" aria-label="Products">
      <div className="sx-block-head">
        <h3><Icon name="box" size={14} /> Products customers write about</h3>
        <span className="sx-meta">{products.length}</span>
        {watchCount ? (
          <div className="sx-block-tools">
            <button type="button" className={`sx-btn sx-btn-quiet ${watchOnly ? 'sx-on' : ''}`} onClick={() => setWatchOnly((v) => !v)}><Icon name="flag" size={13} /> Watch list · {watchCount}</button>
          </div>
        ) : null}
      </div>
      {!rows.length ? <p className="sx-dim">No tickets linked to a product yet. Products show up once tickets match a Shopify order.</p> : (
        <div className="sx-table-wrap">
          <table className="sx-table sx-products-table">
            <thead>
              <tr><th>Product</th><th className="sx-num">Tickets</th><th className="sx-num" title="Damaged, wrong item, size, not as described">Problems</th><th className="sx-num">Refunds</th><th className="sx-num">Refunded</th><th>Mostly</th></tr>
            </thead>
            <tbody>
              {rows.map((p) => {
                const cat = topCategory(p.by_category);
                return (
                  <tr key={p.title}>
                    <td>
                      <span className="sx-prod-cell">
                        <Thumb src={p.image} alt="" size={36} />
                        <span><b>{p.title}</b>{p.watch ? <em className="sx-watch"><Icon name="flag" size={11} /> Watch</em> : null}<small>{p.orders} order{p.orders === 1 ? '' : 's'}</small></span>
                      </span>
                    </td>
                    <td className="sx-num">{p.tickets}</td>
                    <td className="sx-num">{p.problems || '—'}</td>
                    <td className="sx-num">{p.refunds || '—'}</td>
                    <td className="sx-num">{moneyMap(p.refunded)}</td>
                    <td>{cat ? (CAT[cat]?.short || cat) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="sx-dim sx-small">Watch = 3+ customers reported a problem, or 2+ refunds. Check the supplier, the photos and the size chart.</p>
    </section>
  );
}

export function SupportSummary({ stores }) {
  const [days, setDays] = useState('30');
  const [store, setStore] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setData(null);
    const params = new URLSearchParams({ days });
    if (store) params.set('store', store);
    api(`/api/cs/desk/summary?${params}`)
      .then((body) => { if (live) { setData(body); setError(''); } })
      .catch((err) => { if (live) setError(err.message || 'Could not load the summary.'); });
    return () => { live = false; };
  }, [days, store]);

  const m = data?.metrics || {};
  const refundPct = m.refunds?.pct_of_revenue;
  return (
    <div className="sx-summary">
      <div className="sx-summary-bar">
        <div className="sx-seg">
          {[['7', '7 days'], ['30', '30 days'], ['90', '90 days']].map(([k, l]) => <button type="button" key={k} className={days === k ? 'sx-on' : ''} onClick={() => setDays(k)}>{l}</button>)}
        </div>
        {stores.length > 1 ? (
          <select aria-label="Store" value={store} onChange={(event) => setStore(event.target.value)}>
            <option value="">All stores</option>
            {stores.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.display_name || s.store_slug}</option>)}
          </select>
        ) : null}
      </div>
      {error ? <p className="sx-empty sx-error" role="alert">{error}</p> : null}
      {!data && !error ? <p className="sx-empty">Loading…</p> : null}
      {data ? (
        <>
          <div className="sx-tiles">
            <Tile label="Tickets" value={data.tickets} hint={`New conversations, last ${data.days} days`} />
            <Tile label="Open now" value={`${m.open_now ?? 0}${m.late_now ? ` · ${m.late_now} late` : ''}`} hint="Waiting for us" tone={m.late_now ? 'warn' : ''} />
            <Tile label="First reply" value={minutesLabel(m.first_response_minutes?.avg)} hint="Average. Aim under 12h." />
            <Tile label="Refunds" value={refundPct === null || refundPct === undefined ? '—' : `${refundPct}%`} hint="Of sales. Keep under 5%." tone={refundPct > 10 ? 'bad' : refundPct > 5 ? 'warn' : ''} />
            <Tile label="Kept by partials" value={moneyMap(m.money_kept)} hint={m.partial_offers?.acceptance_rate == null ? 'Order value saved by partial refunds' : `${pct(m.partial_offers.acceptance_rate)} of offers accepted`} />
            <Tile label="Chargebacks stopped" value={`${m.chargebacks_prevented ?? 0} / ${m.chargeback_threats ?? 0}`} hint={`${m.disputes_opened ?? 0} disputes opened`} tone={m.disputes_opened ? 'bad' : ''} />
          </div>
          <DailyChart series={data.series} />
          <div className="sx-summary-grid">
            <BarList title="Why they write" icon="chat" rows={(data.reasons || []).map((r) => ({ key: r.intent, label: r.label, count: r.count }))} empty="No tickets in this period." />
            <BarList title="Categories" icon="list" rows={(data.categories || []).filter((c) => c.count).map((c) => ({ key: c.key, label: c.label, count: c.count }))} empty="No tickets in this period." />
          </div>
          <ProductTable products={data.products || []} />
        </>
      ) : null}
    </div>
  );
}
