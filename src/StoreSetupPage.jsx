import { useCallback, useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner } from './ui.jsx';
import { ComposioAccountSelect } from './ComposioAccountSelect.jsx';
import { resetStoresCache } from './useStores.js';

const FIX_LINKS = {
  google_ads: '#ads',
  tracking: '#tracking',
  meta: '#meta',
  labelizer: '#labels',
  support: '#support-settings',
};

// R86: per-store Setup checklist. Green/red per feature, with what is missing and where to fix it.
export function StoreSetupPage({ slug }) {
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [account, setAccount] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [detected, setDetected] = useState([]);
  const [shop, setShop] = useState({ shop_domain: '', client_id: '', client_secret: '' });

  const load = useCallback(async () => {
    try {
      const [checklist, ads] = await Promise.all([
        api(`/api/stores/${slug}/setup-checklist`),
        api('/api/ads/accounts').catch(() => ({ accounts: [] })),
      ]);
      setList(checklist);
      const row = (ads.accounts || []).find((a) => a.store_slug === slug);
      setAccount(row?.composio_googleads_account || '');
      setCustomerId(row?.customer_id || '');
    } catch (err) {
      setError(err.message);
    }
  }, [slug]);

  useEffect(() => { setList(null); load(); }, [load]);

  async function run(key, fn, done) {
    setBusy(key);
    setError('');
    setNotice('');
    try { await fn(); if (done) setNotice(done); await load(); } catch (err) { setError(err.message); } finally { setBusy(''); }
  }

  const saveShopify = () => run('shopify', async () => {
    await api(`/api/stores/${slug}/shopify`, { method: 'PUT', body: shop });
    setShop((s) => ({ ...s, client_secret: '' }));
    resetStoresCache();
    const test = await api(`/api/stores/${slug}/shopify/test`).catch((e) => ({ ok: false, error: e.message }));
    if (test && test.ok === false) throw new Error(test.error || 'Shopify test failed.');
  }, 'Shopify saved and tested.');

  const saveAds = () => run('ads', () => api(`/api/ads/accounts/${slug}`, {
    method: 'PUT',
    body: { composio_googleads_account: account, customer_id: customerId },
  }), 'Google Ads saved.');

  const detect = () => run('detect', async () => {
    const res = await api(`/api/ads/detect-accounts/${slug}`, { method: 'POST', body: { composio_googleads_account: account } });
    setDetected(res.customer_ids || []);
    if (res.customer_ids?.length === 1) setCustomerId(res.customer_ids[0]);
  });

  return (
    <div className="panel">
      <h2>Setup · {slug}</h2>
      <p className="muted"><a href="#settings">← All stores</a></p>
      {error && <Banner kind="bad">{error}</Banner>}
      {notice && <Banner kind="ok">{notice}</Banner>}
      {!list ? <p className="muted">Loading…</p> : (
        <>
          <p className="muted">{list.ready ? 'Everything required is set.' : 'Red items need attention.'}</p>
          <ul className="setup-list" style={{ listStyle: 'none', padding: 0, margin: '8px 0' }}>
            {list.items.map((item) => {
              const color = item.status === 'ok' ? '#3fb950' : item.status === 'missing' ? '#f85149' : '#8b949e';
              return (
                <li key={item.key} style={{ display: 'flex', gap: 10, padding: '6px 0', borderBottom: '1px solid #21262d', alignItems: 'baseline' }}>
                  <span aria-label={item.status} title={item.status} style={{ color, fontSize: 14 }}>●</span>
                  <span style={{ minWidth: 190 }}>{item.label}</span>
                  <span className="muted" style={{ flex: 1, fontSize: 12 }}>{item.detail}</span>
                  {item.status !== 'ok' && item.fix ? (
                    FIX_LINKS[item.key] ? <a href={FIX_LINKS[item.key]} style={{ fontSize: 12 }}>{item.fix}</a> : <span className="muted" style={{ fontSize: 12 }}>{item.fix}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>

          <h3>Shopify</h3>
          <div className="form-grid">
            <label>Shopify domain<input value={shop.shop_domain} placeholder="store.myshopify.com" onChange={(e) => setShop((s) => ({ ...s, shop_domain: e.target.value }))} /></label>
            <label>Client ID<input value={shop.client_id} onChange={(e) => setShop((s) => ({ ...s, client_id: e.target.value }))} /></label>
            <label>Client secret<input type="password" value={shop.client_secret} autoComplete="off" onChange={(e) => setShop((s) => ({ ...s, client_secret: e.target.value }))} /></label>
          </div>
          <button className="btn" type="button" disabled={busy === 'shopify'} onClick={saveShopify}>Save and test</button>

          <h3>Google Ads</h3>
          <div className="form-grid">
            <label>Composio account<ComposioAccountSelect value={account} onChange={setAccount} /></label>
            <label>Customer ID<input value={customerId} inputMode="numeric" placeholder="1234567890" onChange={(e) => setCustomerId(e.target.value)} /></label>
          </div>
          {detected.length > 1 && (
            <p className="muted" style={{ fontSize: 12 }}>
              {detected.map((id) => <button key={id} type="button" className="btn ghost" onClick={() => setCustomerId(id)}>{id}</button>)}
            </p>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn ghost" type="button" disabled={!account || busy === 'detect'} onClick={detect}>Detect customer ID</button>
            <button className="btn" type="button" disabled={busy === 'ads'} onClick={saveAds}>Save</button>
          </div>
        </>
      )}
    </div>
  );
}
