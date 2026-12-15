import { useEffect, useState } from 'react';
import { api } from './api.js';

// R86: Google Ads Composio account picker. Lists connected accounts from the server;
// "Not set" means the store is blocked for Google Ads until one is chosen.
export function ComposioAccountSelect({ value, onChange, className, style }) {
  const [accounts, setAccounts] = useState([]);
  useEffect(() => {
    let stop = false;
    api('/api/composio/googleads-accounts')
      .then((body) => { if (!stop) setAccounts(body.accounts || []); })
      .catch(() => {});
    return () => { stop = true; };
  }, []);
  const ids = accounts.map((a) => a.id);
  const options = value && !ids.includes(value) ? [...ids, value] : ids;
  return (
    <select className={className} style={style} value={value || ''} onChange={(e) => onChange(e.target.value)}>
      <option value="">Not set (blocked)</option>
      {options.map((id) => {
        const a = accounts.find((x) => x.id === id);
        const extra = a?.customer_ids?.length ? ` · ${a.customer_ids.join(', ')}` : '';
        return <option key={id} value={id}>{id}{extra}</option>;
      })}
    </select>
  );
}
