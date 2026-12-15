import { useCallback, useEffect, useRef, useState } from 'react';
import { useStores } from '../useStores.js';
import { api } from '../api.js';

const STALENESS_MS = 15 * 60 * 1000; // 15 min

const STATUS_COLORS = {
  ACTIVE: '#3fb950',
  DRAFT: '#8b949e',
  ARCHIVED: '#484f58',
};

function StatusPill({ status }) {
  return (
    <span style={{
      background: STATUS_COLORS[status] || '#30363d',
      color: '#fff',
      borderRadius: 3,
      padding: '1px 6px',
      fontSize: 11,
      fontWeight: 600,
      flexShrink: 0,
    }}>
      {status || '—'}
    </span>
  );
}

function Thumb({ url, title }) {
  if (!url) return <div style={{ width: 36, height: 36, borderRadius: 4, background: '#161b22', flexShrink: 0 }} />;
  return (
    <img
      src={url}
      alt={title}
      width={36}
      height={36}
      style={{ borderRadius: 4, objectFit: 'cover', flexShrink: 0 }}
      loading="lazy"
    />
  );
}

function minsAgo(iso) {
  if (!iso) return null;
  const ms = Date.now() - new Date(iso).getTime();
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} h ago`;
  return `${Math.round(hrs / 24)} d ago`;
}

// Admin URL from the store's own Shopify domain (handle = domain without .myshopify.com).
function shopifyAdminUrl(store, productId) {
  const handle = String(store?.shopify_domain || '').replace(/\.myshopify\.com$/i, '') || store?.slug || '';
  return `https://admin.shopify.com/store/${handle}/products/${productId}`;
}

function copyText(text) {
  try { navigator.clipboard.writeText(text); } catch { /* ignore */ }
}

export function LookupPage() {
  const { stores } = useStores();
  const STORES = stores.map((s) => s.slug);
  const STORE_NAMES = Object.fromEntries(stores.map((s) => [s.slug, s.name]));
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [storeFilter, setStoreFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [has1688, setHas1688] = useState(false);
  const [results, setResults] = useState([]);
  const [statusData, setStatusData] = useState([]);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState({});
  const [copied, setCopied] = useState('');
  const inputRef = useRef(null);
  const debounceRef = useRef(null);

  // Autofocus on mount
  useEffect(() => { inputRef.current?.focus(); }, []);

  // Debounce query
  useEffect(() => {
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setDebouncedQuery(query), 150);
    return () => clearTimeout(debounceRef.current);
  }, [query]);

  // Keyboard: Enter opens first result's 1688 link
  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Enter' && document.activeElement === inputRef.current) {
        const first = results.find((r) => r.supplier_url);
        if (first) window.open(first.supplier_url, '_blank', 'noopener');
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [results]);

  // Load status and trigger background syncs if stale
  const loadStatus = useCallback(async () => {
    try {
      const data = await api('/api/lookup/status');
      setStatusData(data.stores || []);
      // Check staleness and trigger syncs
      for (const s of data.stores || []) {
        const stale = !s.last_sync_at || Date.now() - new Date(s.last_sync_at).getTime() > STALENESS_MS;
        if (stale && !s.syncing) {
          api(`/api/lookup/sync/${s.store_slug}`, { method: 'POST' }).catch(() => {});
          setSyncing((prev) => ({ ...prev, [s.store_slug]: true }));
        } else {
          setSyncing((prev) => ({ ...prev, [s.store_slug]: s.syncing }));
        }
      }
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    loadStatus();
    const timer = setInterval(loadStatus, 15000);
    return () => clearInterval(timer);
  }, [loadStatus]);

  // Search
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const params = new URLSearchParams();
    if (debouncedQuery) params.set('q', debouncedQuery);
    if (storeFilter) params.set('store', storeFilter);
    if (statusFilter) params.set('status', statusFilter);
    if (has1688) params.set('has1688', '1');
    params.set('limit', '50');
    api(`/api/lookup/search?${params}`)
      .then((data) => { if (!cancelled) { setResults(data.results || []); setLoading(false); } })
      .catch(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [debouncedQuery, storeFilter, statusFilter, has1688]);

  function triggerRefresh(storeSlug) {
    setSyncing((prev) => ({ ...prev, [storeSlug]: true }));
    api(`/api/lookup/sync/${storeSlug}`, { method: 'POST' })
      .then(() => { setTimeout(loadStatus, 2000); })
      .catch(() => {})
      .finally(() => { setTimeout(() => setSyncing((prev) => ({ ...prev, [storeSlug]: false })), 8000); });
  }

  // Header stats
  const totalProducts = statusData.reduce((s, x) => s + (x.product_count || 0), 0);
  const totalWith1688 = statusData.reduce((s, x) => s + (x.with_link_count || 0), 0);
  const lastSyncAts = statusData.map((s) => s.last_sync_at).filter(Boolean).sort();
  const oldestSync = lastSyncAts[0];
  const anyStore = storeFilter ? statusData.find((s) => s.store_slug === storeFilter) : null;
  const displayCount = anyStore ? anyStore.product_count : totalProducts;
  const displayWith1688 = anyStore ? anyStore.with_link_count : totalWith1688;

  return (
    <div style={{ padding: '0 0 40px' }}>
      {/* Header */}
      <div style={{ padding: '12px 20px 8px', borderBottom: '1px solid #21262d' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <input
            ref={inputRef}
            type="search"
            placeholder="Search products, SKU, 1688 link, handle…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{
              flex: 1, minWidth: 220,
              background: '#0d1117', border: '1px solid #30363d', borderRadius: 6,
              color: '#e6edf3', padding: '7px 12px', fontSize: 14,
              outline: 'none',
            }}
            onFocus={(e) => { e.target.style.borderColor = '#58a6ff'; }}
            onBlur={(e) => { e.target.style.borderColor = '#30363d'; }}
          />
          {/* Store filter chips */}
          <div style={{ display: 'flex', gap: 6 }}>
            {['', ...STORES].map((slug) => (
              <button
                key={slug || 'all'}
                onClick={() => setStoreFilter(slug)}
                style={{
                  background: storeFilter === slug ? '#1f6feb' : '#21262d',
                  border: 'none', borderRadius: 20, color: '#e6edf3',
                  padding: '4px 12px', fontSize: 12, cursor: 'pointer',
                }}
              >
                {slug ? STORE_NAMES[slug] || slug : 'All'}
              </button>
            ))}
          </div>
          {/* Status filter */}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{
              background: '#21262d', border: '1px solid #30363d', borderRadius: 6,
              color: '#e6edf3', padding: '5px 10px', fontSize: 12, cursor: 'pointer',
            }}
          >
            <option value="">All statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="DRAFT">Draft</option>
            <option value="ARCHIVED">Archived</option>
          </select>
          {/* Has 1688 toggle */}
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#8b949e', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={has1688}
              onChange={(e) => setHas1688(e.target.checked)}
              style={{ cursor: 'pointer' }}
            />
            Only with 1688 link
          </label>
        </div>
        {/* Stats row */}
        <div style={{ marginTop: 8, fontSize: 12, color: '#8b949e', display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
          <span>
            <strong style={{ color: '#e6edf3' }}>{displayCount.toLocaleString()}</strong> products ·{' '}
            <strong style={{ color: '#e6edf3' }}>{displayWith1688.toLocaleString()}</strong> with 1688 links
            {oldestSync ? ` · synced ${minsAgo(oldestSync)}` : ' · never synced'}
          </span>
          {/* Per-store refresh buttons */}
          {STORES.map((slug) => {
            const s = statusData.find((x) => x.store_slug === slug);
            const isSyncingNow = syncing[slug] || s?.syncing;
            return (
              <button
                key={slug}
                onClick={() => triggerRefresh(slug)}
                disabled={isSyncingNow}
                style={{
                  background: 'none', border: '1px solid #30363d', borderRadius: 4,
                  color: '#8b949e', padding: '2px 8px', fontSize: 11, cursor: isSyncingNow ? 'not-allowed' : 'pointer',
                  opacity: isSyncingNow ? 0.6 : 1,
                }}
              >
                {isSyncingNow ? '⟳ Syncing…' : `↻ Refresh ${STORE_NAMES[slug] || slug}`}
              </button>
            );
          })}
        </div>
      </div>

      {/* Results table */}
      <div style={{ padding: '0 20px' }}>
        {loading && !results.length && (
          <p style={{ color: '#8b949e', fontSize: 13, padding: '20px 0' }}>Searching…</p>
        )}
        {!loading && !results.length && (
          <p style={{ color: '#8b949e', fontSize: 13, padding: '20px 0' }}>
            {query ? 'No products match.' : 'Type a product name to search.'}
          </p>
        )}
        {results.map((row) => (
          <ProductRow
            key={`${row.store_slug}-${row.shopify_product_id}`}
            row={row}
            copied={copied}
            onCopy={(text, key) => {
              copyText(text);
              setCopied(key);
              setTimeout(() => setCopied(''), 1500);
            }}
          />
        ))}
        {results.length === 50 && (
          <p style={{ color: '#8b949e', fontSize: 12, padding: '8px 0' }}>
            Showing first 50 results — refine your query for more.
          </p>
        )}
      </div>
    </div>
  );
}

function ProductRow({ row, copied, onCopy }) {
  const { stores } = useStores();
  const store = stores.find((s) => s.slug === row.store_slug);
  const adminUrl = shopifyAdminUrl(store || { slug: row.store_slug }, row.shopify_product_id);
  const copyKey = `${row.store_slug}-${row.shopify_product_id}`;

  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0',
      borderBottom: '1px solid #161b22', flexWrap: 'wrap',
    }}>
      <Thumb url={row.image_url} title={row.title} />

      {/* Title + store + status */}
      <div style={{ flex: 1, minWidth: 160 }}>
        <div style={{ fontWeight: 500, fontSize: 13, color: '#e6edf3', lineHeight: 1.3 }}>
          {row.title || '(no title)'}
        </div>
        <div style={{ fontSize: 11, color: '#8b949e', marginTop: 2, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <span>{store?.name || row.store_slug}</span>
          {row.vendor && <span>· {row.vendor}</span>}
          {row.skus && <span style={{ fontFamily: 'monospace' }}>· {row.skus.split(' ').slice(0, 3).join(', ')}{row.skus.split(' ').length > 3 ? '…' : ''}</span>}
        </div>
      </div>

      <StatusPill status={row.status} />

      {/* 1688 link */}
      {row.supplier_url ? (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <a
            href={row.supplier_url}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: '#58a6ff', fontSize: 12, textDecoration: 'none', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            title={row.supplier_url}
          >
            1688{row.offer_id ? ` #${row.offer_id}` : ''}
          </a>
          <button
            onClick={() => onCopy(row.supplier_url, copyKey)}
            title="Copy 1688 link"
            style={{
              background: 'none', border: '1px solid #30363d', borderRadius: 4,
              color: '#8b949e', padding: '1px 6px', fontSize: 11, cursor: 'pointer',
            }}
          >
            {copied === copyKey ? '✓' : 'Copy'}
          </button>
        </div>
      ) : (
        <span style={{ color: '#484f58', fontSize: 12 }}>No 1688 link</span>
      )}

      {/* Competitor/source link */}
      {row.source_url && (
        <a
          href={row.source_url}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: '#8b949e', fontSize: 11, textDecoration: 'none' }}
          title={row.source_url}
        >
          Source
        </a>
      )}

      {/* Shopify admin link */}
      <a
        href={adminUrl}
        target="_blank"
        rel="noopener noreferrer"
        style={{ color: '#8b949e', fontSize: 11, textDecoration: 'none', flexShrink: 0 }}
      >
        Shopify ↗
      </a>
    </div>
  );
}
