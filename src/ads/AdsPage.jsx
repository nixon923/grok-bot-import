import { useEffect, useState } from 'react';
import { api } from '../api.js';

// Ads → Performance. M0: shell + empty states. Data table arrives with M2.
export function AdsPage() {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let stop = false;
    api('/api/ads/accounts')
      .then((body) => { if (!stop) setInfo(body); })
      .catch((err) => { if (!stop) setError(err.message || 'Could not load ads accounts.'); });
    return () => { stop = true; };
  }, []);

  const account = info?.accounts?.find((row) => row.enabled && row.customer_id) || null;
  const configured = Boolean(account);
  const synced = Boolean(account?.last_synced_at);

  return (
    <div className="ads">
      <header className="spy2-head">
        <div className="spy2-title">
          <h1>Performance</h1>
          <p>{info?.mock ? 'Sample data' : ' '}</p>
        </div>
      </header>
      {error ? <p className="spy2-error" role="alert">{error}</p> : null}
      {info === null && !error ? <p className="spy2-empty">Loading…</p> : null}
      {info && !configured ? <p className="spy2-empty">Connect Google Ads in Ads settings</p> : null}
      {info && configured && !synced ? (
        <div className="ads-empty-sync">
          <p className="spy2-empty">No data yet</p>
        </div>
      ) : null}
    </div>
  );
}
