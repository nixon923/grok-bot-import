import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { CAT, Icon, minutesLabel, moneyMap, Thumb } from './ui.jsx';
import { SupplierList } from './SupplierBox.jsx';

// Insights: plain numbers and names, no charts. Supplier messages still to send, one line per
// store, then the two things worth acting on: products causing trouble and why people write.

function Stores({ stores }) {
  return (
    <section className="sx-block" aria-label="Stores">
      <ul className="hd-stats">
        <li className="hd-stats-head"><span /><span>Open</span><span>Late</span><span>First reply</span><span>Refunds</span></li>
        {stores.map((s) => (
          <li key={s.store_slug}>
            <b>{s.name}</b><span>{s.open}</span><span className={s.late ? 'sx-late' : ''}>{s.late || 0}</span>
            <span>{minutesLabel(s.first_reply_minutes)}</span><span className={s.refunds_pct > 5 ? 'sx-late' : ''}>{s.refunds_pct == null ? '—' : `${s.refunds_pct}%`}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function topCategory(byCategory) {
  const entries = Object.entries(byCategory || {}).sort((a, b) => b[1] - a[1]);
  return entries[0]?.[0] || null;
}

function Attention({ products }) {
  const rows = products.filter((p) => p.watch || p.problems).slice(0, 8);
  return (
    <section className="sx-block sx-attn" aria-label="Products to check">
      <div className="sx-block-head">
        <h3><Icon name="flag" size={14} /> Products to check</h3>
      </div>
      {!rows.length ? <p className="sx-dim">No product has repeat problems.</p> : (
        <ul className="sx-attn-list">
          {rows.map((p) => {
            const cat = topCategory(p.by_category);
            return (
              <li key={p.title}>
                <Thumb src={p.image} alt="" size={40} />
                <span className="sx-attn-main">
                  <b>{p.title}</b>
                  <small>{p.tickets} ticket{p.tickets === 1 ? '' : 's'} · {p.problems || 0} problem{p.problems === 1 ? '' : 's'}{p.refunds ? ` · ${p.refunds} refund${p.refunds === 1 ? '' : 's'} ${moneyMap(p.refunded)}` : ''}{cat ? ` · mostly ${CAT[cat]?.short?.toLowerCase() || cat}` : ''}</small>
                </span>
                {p.watch ? <span className="sx-pill sx-pill-bad">Watch</span> : <span className="sx-pill sx-pill-warn">{p.problems}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Reasons({ reasons, total }) {
  const rows = reasons.slice(0, 6);
  return (
    <section className="sx-block sx-reasons" aria-label="Why they write">
      <div className="sx-block-head"><h3><Icon name="chat" size={14} /> Why they write</h3></div>
      {!rows.length ? <p className="sx-dim">No tickets in this period.</p> : (
        <ul>
          {rows.map((r) => (
            <li key={r.intent}>
              <span>{r.label}</span>
              <b>{r.count}</b>
              <em>{total ? `${Math.round((r.count / total) * 100)}%` : ''}</em>
            </li>
          ))}
        </ul>
      )}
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

  const tiles = data?.store_tiles || [];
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
      <SupplierList store={store} />
      {error ? <p className="sx-empty sx-error" role="alert">{error}</p> : null}
      {!data && !error ? <p className="sx-empty">Loading…</p> : null}
      {data ? (
        <>
          {tiles.length ? <Stores stores={tiles} /> : null}
          <div className="sx-summary-grid">
            <Attention products={data.products || []} />
            <Reasons reasons={data.reasons || []} total={data.tickets} />
          </div>
        </>
      ) : null}
    </div>
  );
}
