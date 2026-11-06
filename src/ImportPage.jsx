import { useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { money, when } from './format.js';
import { Banner } from './ui.jsx';

const SAMPLES = [
  {
    id: 'jacket',
    label: 'Adler House · winter jacket',
    body: {
      store: 'adler-house',
      supplier_url: 'https://detail.1688.com/offer/10001.html',
      supplier_image_url: '/placeholders/jacket.svg',
      cost_cny: 45,
      currency: 'CNY',
      keyword_title: "Women's Fleeced Hooded Cinched Waterproof Winter Jacket",
      variant_map: { Color: ['Black', 'Gray'], Size: ['S', 'M', 'L'] },
      aspect_ratio: '1:1',
      margin_pct: 55,
      keyword_volume: 12000,
      trend_score: 0.8,
      notes: 'Sample intake for the US shop.',
    },
  },
  {
    id: 'cushion',
    label: 'Adler House · linen cushion',
    body: {
      store: 'adler-house',
      supplier_url: 'https://detail.1688.com/offer/10002.html',
      supplier_image_url: '/placeholders/cushion.svg',
      cost_cny: 18,
      currency: 'CNY',
      keyword_title: 'Stonewashed Linen Cushion Cover',
      variant_map: { Color: ['Stone', 'Olive'] },
      aspect_ratio: '1:1',
      margin_pct: 55,
      keyword_volume: 2400,
      trend_score: 0.4,
      category: 'Home',
      notes: 'Home piece in a fashion shop. Category override: Home.',
    },
  },
  {
    id: 'knit',
    label: 'Adler Bay · wool sweater',
    body: {
      store: 'adler-bay',
      supplier_url: 'https://detail.1688.com/offer/10003.html',
      supplier_image_url: '/placeholders/knit.svg',
      cost_cny: 38,
      currency: 'CNY',
      keyword_title: "Women's Wool Blend Crewneck Sweater",
      variant_map: { Color: ['Black', 'Gray'], Size: ['S', 'M', 'L'] },
      aspect_ratio: '1:1',
      margin_pct: 55,
      keyword_volume: 8000,
      trend_score: 0.62,
      notes: 'Sample for the UK shop. The desk should say jumper, not sweater.',
    },
  },
];

const FILTERS = ['all', 'candidate', 'approved', 'generating', 'published', 'failed', 'rejected'];

export function ImportPage() {
  const [rows, setRows] = useState(null);
  const [stores, setStores] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [storeFilter, setStoreFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [query, setQuery] = useState('');

  async function reload() {
    const data = await api('/api/candidates');
    setRows(data.candidates);
    return data.candidates;
  }

  useEffect(() => {
    let stop = false;
    async function loadStores() {
      while (!stop) {
        try {
          const data = await api('/api/stores');
          if (!stop) setStores(data.stores);
          return;
        } catch (err) {
          if (!stop) setError(err.message);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    }
    loadStores();
    return () => {
      stop = true;
    };
  }, []);

  useEffect(() => {
    let stop = false;
    let timer;
    async function tick() {
      try {
        const data = await api('/api/candidates');
        if (stop) return;
        setRows(data.candidates);
        const live = data.candidates.some((row) =>
          row.status === 'generating' || ['queued', 'running'].includes(row.latest_job?.status));
        timer = setTimeout(tick, live ? 1000 : 4000);
      } catch (err) {
        if (stop) return;
        setError(err.message);
        timer = setTimeout(tick, 4000);
      }
    }
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, []);

  const counts = useMemo(() => {
    const tally = { all: rows?.length || 0 };
    for (const row of rows || []) tally[row.status] = (tally[row.status] || 0) + 1;
    return tally;
  }, [rows]);

  const visible = (rows || []).filter((row) => {
    if (storeFilter !== 'all' && row.store !== storeFilter) return false;
    if (statusFilter !== 'all' && row.status !== statusFilter) return false;
    if (query && !`${row.keyword_title} ${row.notes}`.toLowerCase().includes(query.toLowerCase())) return false;
    return true;
  });

  async function act(id, run) {
    setBusy(id);
    setError('');
    try {
      await run();
      await reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  return (
    <div>
      <header className="page-head">
        <div>
          <p className="kicker">01 — Queue</p>
          <h1>Import</h1>
          <p className="deck">Bots send a full candidate or just a supplier URL plus the shop slug. You answer yes or no. The desk writes the copy and pushes a Shopify draft.</p>
        </div>
        <details className="menu">
          <summary className="btn ghost">Drop in a sample</summary>
          <div>
            {SAMPLES.map((sample) => (
              <button
                key={sample.id}
                type="button"
                disabled={busy === 'sample'}
                onClick={() => act('sample', () => api('/api/candidates', { method: 'POST', body: sample.body }).then(() => {
                  setStoreFilter('all');
                  setStatusFilter('all');
                  setQuery('');
                }))}
              >
                {sample.label}
              </button>
            ))}
          </div>
        </details>
      </header>

      <Banner>{error}</Banner>

      <section className="plates" aria-label="Shops">
        {stores.map((store) => (
          <article key={store.slug} className="plate">
            <header>
              <h2>{store.name}</h2>
              <span className="mono">{store.slug}</span>
            </header>
            <p>{store.niche}</p>
            <p className="meta">{store.market} · {store.language} · {store.currency_symbol} {store.currency}</p>
            <p className="formula">
              CNY ÷ {store.cny_per_currency} + {store.duty_pct}% duty + {store.currency_symbol}{Number(store.shipping_local).toFixed(2)} shipping, then margin, then {store.vat_pct}% VAT.
            </p>
            <p className={store.shopify_connected ? 'good' : 'warn'}>
              {store.shopify_connected ? `Shopify ${store.shopify_domain}` : 'Shopify token not set'}
            </p>
          </article>
        ))}
      </section>

      <div className="toolbar">
        <div className="filters" role="tablist" aria-label="Shop">
          <button type="button" className={storeFilter === 'all' ? 'on' : ''} onClick={() => setStoreFilter('all')}>All shops</button>
          {stores.map((store) => (
            <button
              key={store.slug}
              type="button"
              className={storeFilter === store.slug ? 'on' : ''}
              onClick={() => setStoreFilter(store.slug)}
            >
              {store.name}
            </button>
          ))}
        </div>
        <label className="search">
          <span className="sr">Search titles</span>
          <input
            value={query}
            placeholder="Search titles"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      <div className="filters status-row">
        {FILTERS.map((status) => (
          <button
            key={status}
            type="button"
            className={statusFilter === status ? 'on' : ''}
            onClick={() => setStatusFilter(status)}
          >
            {status} {counts[status] || 0}
          </button>
        ))}
      </div>

      {rows === null ? <p className="muted">Loading the queue…</p> : null}
      {rows && visible.length === 0 ? (
        <div className="empty">
          <h2>Nothing waiting in this view.</h2>
          <p>Drop in a sample, or have a bot <span className="mono">POST /bot/v1/candidates</span> with the bearer key from Settings. Each body includes the shop slug, so the bot never switches shops.</p>
        </div>
      ) : null}
      <div className="cards">
        {visible.map((row) => (
          <Card key={row.id} row={row} busy={busy === row.id} onAct={act} />
        ))}
      </div>
    </div>
  );
}

function Card({ row, busy, onAct }) {
  const job = row.latest_job;
  const pricing = row.pricing;
  const [broken, setBroken] = useState(false);
  const showYes = ['candidate', 'rejected', 'failed'].includes(row.status);
  const showNo = ['candidate', 'approved', 'failed'].includes(row.status);
  const showRun = ['approved', 'failed', 'published'].includes(row.status);
  const copy = job?.result?.copy;

  return (
    <article className="card">
      {row.supplier_image_url && !broken ? (
        <img
          className="shot"
          src={row.supplier_image_url}
          alt=""
          onError={() => setBroken(true)}
        />
      ) : (
        <div className="ph" aria-hidden="true">{(row.store_name || 'M').slice(0, 1)}</div>
      )}
      <div className="card-body">
        <div className="row">
          <span className="mono">{row.store}</span>
          <span className="pill" data-status={row.status}>{row.status}</span>
        </div>
        <h3>{row.keyword_title}</h3>
        <p className="meta">{row.store_name} · {row.market} · {row.language}</p>
        {pricing ? (
          <>
            <p className="price">{money(pricing.currency_symbol, pricing.retail)} <small>{pricing.currency}</small></p>
            <p className="muted">
              Landed {money(pricing.currency_symbol, pricing.landed)} from {row.currency} {Number(row.cost_cny).toFixed(2)} · margin {row.margin_pct}%
              {row.keyword_volume ? ` · volume ${row.keyword_volume.toLocaleString()}` : ''}
              {row.trend_score != null ? ` · trend ${Number(row.trend_score).toFixed(2)}` : ''}
            </p>
          </>
        ) : null}
        <div className="chips">
          {row.category ? <span className="chip">{row.category}</span> : null}
          {Object.entries(row.variant_map || {}).map(([name, values]) => (
            <span key={name} className="chip"><strong>{name}</strong> {values.join(', ')}</span>
          ))}
        </div>
        {row.notes ? <p className="notes">{row.notes}</p> : null}
        {copy?.chosen_title ? (
          <p className="chosen">Desk title: {copy.chosen_title} <span className="pill" data-status="approved">{copy.source}</span></p>
        ) : null}
        {job?.error ? (
          <p className="banner bad">
            {job.error}{' '}
            {/Shopify/i.test(job.error) ? <a href="#settings">Add the token in Settings</a> : null}
          </p>
        ) : null}
        {job?.result?.shopify?.admin_url ? (
          <p className="good"><a href={job.result.shopify.admin_url} target="_blank" rel="noreferrer">Shopify draft {job.shopify_product_id}</a></p>
        ) : null}
        {showRun && !row.shopify_connected && row.status !== 'published' ? (
          <p className="hint">No Shopify token on this shop. The job still writes copy and price, then stops with a clear error.</p>
        ) : null}
        <div className="actions">
          {showYes ? (
            <button className="btn pine" type="button" disabled={busy} onClick={() => onAct(row.id, () => api(`/api/candidates/${row.id}/approve`, { method: 'POST' }))}>
              {row.status === 'candidate' ? 'Yes' : 'Restore'}
            </button>
          ) : null}
          {showNo ? (
            <button className="btn danger" type="button" disabled={busy} onClick={() => onAct(row.id, () => api(`/api/candidates/${row.id}/reject`, { method: 'POST' }))}>
              No
            </button>
          ) : null}
          {row.status === 'generating' ? (
            <button className="btn" type="button" disabled>Working…</button>
          ) : null}
          {showRun ? (
            <button className="btn" type="button" disabled={busy} onClick={() => onAct(row.id, () => api('/api/jobs', { method: 'POST', body: { candidate_id: row.id } }))}>
              {row.status === 'published' ? 'Push another draft' : 'Generate & push'}
            </button>
          ) : null}
          <a className="text-link" href={row.supplier_url} target="_blank" rel="noreferrer">Supplier</a>
        </div>
        {job ? (
          <details>
            <summary>Job {job.id} · {job.status} · {when(job.updated_at)}</summary>
            {pricing ? (
              <p className="muted">
                Product {money(pricing.currency_symbol, pricing.product_local)} + duty {money(pricing.currency_symbol, pricing.duty)} + ship {money(pricing.currency_symbol, pricing.shipping)} = landed {money(pricing.currency_symbol, pricing.landed)}. VAT {money(pricing.currency_symbol, pricing.vat)}.
              </p>
            ) : null}
            {copy?.description_html ? (
              <div className="prose" dangerouslySetInnerHTML={{ __html: copy.description_html }} />
            ) : null}
            <pre className="log">{(job.logs || []).map((line) => `${line.t.slice(11, 19)}  ${line.message}`).join('\n')}</pre>
          </details>
        ) : null}
      </div>
    </article>
  );
}
