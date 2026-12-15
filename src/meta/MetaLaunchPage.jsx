import { useCallback, useEffect, useRef, useState } from 'react';
import { useStores } from '../useStores.js';
import { api } from '../api.js';

const MARKET_COUNTRY = { US: 'US', UK: 'GB', DE: 'DE', CA: 'CA' };

// ── Small helpers ──────────────────────────────────────────────────────────────

function chip(style) {
  return {
    display: 'inline-flex', alignItems: 'center', gap: 4,
    background: '#21262d', border: '1px solid #30363d', borderRadius: 4,
    padding: '2px 8px', fontSize: 12, color: '#e6edf3', ...style,
  };
}

function formatAudience(lower, upper) {
  if (!lower && !upper) return '';
  const fmt = (n) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n);
  if (lower && upper) return `${fmt(lower)}–${fmt(upper)}`;
  return `${fmt(lower || upper)}+`;
}

// ── Typeahead chip input for one interest group ────────────────────────────────

function InterestGroupInput({ label, store, interests, onChange }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const debounceRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    clearTimeout(debounceRef.current);
    if (q.length < 2) { setResults([]); return; }
    setLoading(true);
    debounceRef.current = setTimeout(async () => {
      try {
        const data = await api(`/api/meta/interests?store=${encodeURIComponent(store)}&q=${encodeURIComponent(q)}`);
        setResults(data.results || []);
      } catch { setResults([]); }
      setLoading(false);
    }, 300);
    return () => clearTimeout(debounceRef.current);
  }, [q, store]);

  function add(interest) {
    if (!interests.find((i) => i.id === interest.id)) {
      onChange([...interests, interest]);
    }
    setQ('');
    setResults([]);
    inputRef.current?.focus();
  }

  function remove(id) {
    onChange(interests.filter((i) => i.id !== id));
  }

  return (
    <div style={{ flex: 1, minWidth: 200 }}>
      <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 4, fontWeight: 600 }}>{label}</div>
      <div style={{
        background: '#0d1117', border: '1px solid #30363d', borderRadius: 6,
        padding: '6px 8px', minHeight: 44,
      }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: interests.length ? 4 : 0 }}>
          {interests.map((i) => (
            <span key={i.id} style={chip({ background: '#1f2937', border: '1px solid #374151' })}>
              {i.name}
              <button
                type="button"
                onClick={() => remove(i.id)}
                style={{ background: 'none', border: 'none', color: '#6e7681', cursor: 'pointer', padding: 0, lineHeight: 1, fontSize: 13 }}
                aria-label={`Remove ${i.name}`}
              >×</button>
            </span>
          ))}
        </div>
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search interests…"
          style={{
            background: 'none', border: 'none', outline: 'none',
            color: '#e6edf3', fontSize: 13, width: '100%',
          }}
        />
      </div>
      {(results.length > 0 || loading) && (
        <div style={{
          background: '#161b22', border: '1px solid #30363d', borderRadius: 6,
          marginTop: 2, maxHeight: 200, overflowY: 'auto',
          boxShadow: '0 4px 16px #0005',
        }}>
          {loading && <div style={{ padding: '8px 12px', color: '#8b949e', fontSize: 12 }}>Searching…</div>}
          {results.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => add(r)}
              style={{
                display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                width: '100%', background: 'none', border: 'none',
                padding: '7px 12px', color: '#e6edf3', cursor: 'pointer',
                fontSize: 13, textAlign: 'left',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = '#21262d'; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}
            >
              <span>{r.name}</span>
              <span style={{ color: '#8b949e', fontSize: 11 }}>{formatAudience(r.audience_size_lower_bound, r.audience_size_upper_bound)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Settings drawer ────────────────────────────────────────────────────────────

function SettingsDrawer({ store, storeName, defaultCountry, settings, onSave, onClose }) {
  const [form, setForm] = useState({
    ad_account_id: settings?.ad_account_id || '',
    page_id: settings?.page_id || '',
    pixel_id: settings?.pixel_id || '',
    instagram_actor_id: settings?.instagram_actor_id || '',
    default_country: settings?.default_country || defaultCountry || '',
    default_budget_minor: settings?.default_budget_minor ?? 9000,
    default_primary_text: settings?.default_primary_text || '',
    default_headline: settings?.default_headline || '',
    default_description: settings?.default_description || '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(e) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const saved = await api(`/api/meta/settings/${store}`, { method: 'PUT', body: form });
      onSave(saved);
    } catch (err) {
      setError(err.message || 'Save failed.');
    }
    setSaving(false);
  }

  const field = (key, label, placeholder = '', type = 'text') => (
    <label style={{ display: 'block', marginBottom: 10 }}>
      <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 3, fontWeight: 600 }}>{label}</div>
      <input
        type={type}
        value={form[key]}
        placeholder={placeholder}
        onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
        style={{
          width: '100%', background: '#0d1117', border: '1px solid #30363d',
          borderRadius: 6, color: '#e6edf3', fontSize: 13, padding: '6px 10px',
        }}
      />
    </label>
  );

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 100, display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-end',
    }}>
      <button type="button" onClick={onClose} style={{ position: 'absolute', inset: 0, background: '#0007', border: 'none', cursor: 'default' }} aria-label="Close" />
      <form
        onSubmit={save}
        style={{
          position: 'relative', width: 380, maxWidth: '100vw', background: '#161b22',
          borderLeft: '1px solid #30363d', padding: '20px 20px', overflowY: 'auto',
          height: '100vh', display: 'flex', flexDirection: 'column', gap: 2,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <strong style={{ fontSize: 14 }}>Meta Settings — {storeName || store}</strong>
          <button type="button" onClick={onClose} style={{ background: 'none', border: 'none', color: '#8b949e', fontSize: 18, cursor: 'pointer', lineHeight: 1 }}>×</button>
        </div>
        <div style={{ marginBottom: 10 }}>
          <span style={{
            ...chip({}),
            background: settings?.token_configured ? '#0f2a0f' : '#2a0f0f',
            border: `1px solid ${settings?.token_configured ? '#238636' : '#f85149'}`,
            color: settings?.token_configured ? '#3fb950' : '#f85149',
          }}>
            {settings?.token_configured ? '● Token configured' : '● Token missing (set META_ACCESS_TOKEN env)'}
          </span>
        </div>
        {field('ad_account_id', 'Ad Account ID', 'act_123456 or 123456')}
        {field('page_id', 'Page ID', '123456789')}
        {field('pixel_id', 'Pixel ID', '123456789')}
        {field('instagram_actor_id', 'Instagram Actor ID (optional)', '123456789')}
        {field('default_country', 'Default Country', 'US')}
        <label style={{ display: 'block', marginBottom: 10 }}>
          <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 3, fontWeight: 600 }}>Default Daily Budget (minor units, e.g. 9000 = $90.00)</div>
          <input
            type="number"
            value={form.default_budget_minor}
            min={100}
            onChange={(e) => setForm((f) => ({ ...f, default_budget_minor: Number(e.target.value) }))}
            style={{ width: '100%', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, color: '#e6edf3', fontSize: 13, padding: '6px 10px' }}
          />
        </label>
        <label style={{ display: 'block', marginBottom: 10 }}>
          <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 3, fontWeight: 600 }}>Default Primary Text</div>
          <textarea
            value={form.default_primary_text}
            onChange={(e) => setForm((f) => ({ ...f, default_primary_text: e.target.value }))}
            rows={3}
            style={{ width: '100%', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, color: '#e6edf3', fontSize: 13, padding: '6px 10px', resize: 'vertical' }}
          />
        </label>
        {field('default_headline', 'Default Headline')}
        {field('default_description', 'Default Description')}
        {error && <div style={{ color: '#f85149', fontSize: 12, marginBottom: 8 }}>{error}</div>}
        <button
          type="submit"
          disabled={saving}
          style={{ marginTop: 'auto', background: '#238636', border: 'none', borderRadius: 6, color: '#fff', padding: '8px 16px', cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1 }}
        >
          {saving ? 'Saving…' : 'Save Settings'}
        </button>
      </form>
    </div>
  );
}

// ── Main page ──────────────────────────────────────────────────────────────────

export function MetaLaunchPage() {
  const { stores: storeList, first: firstStore } = useStores();
  const [storeSel, setStore] = useState('');
  const store = storeSel || firstStore;
  const STORES = storeList.map((s) => s.slug);
  const STORE_NAMES = Object.fromEntries(storeList.map((s) => [s.slug, s.name]));
  const DEFAULT_COUNTRIES = Object.fromEntries(storeList.map((s) => [s.slug, MARKET_COUNTRY[s.market] || 'US']));
  const [settings, setSettings] = useState(null);
  const [showSettings, setShowSettings] = useState(false);

  // Product search
  const [productQuery, setProductQuery] = useState('');
  const [productResults, setProductResults] = useState([]);
  const [productSearching, setProductSearching] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState(null);
  const [productDetail, setProductDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const productDebounceRef = useRef(null);

  // Image selection (default first 4)
  const [selectedImages, setSelectedImages] = useState([]);

  // Interest groups (3 groups)
  const [groups, setGroups] = useState([[], [], []]);

  // Copy + settings
  const [primaryText, setPrimaryText] = useState('');
  const [headline, setHeadline] = useState('');
  const [description, setDescription] = useState('');
  const [dailyBudget, setDailyBudget] = useState('');
  const [country, setCountry] = useState('');
  const [gender, setGender] = useState('all');

  // Plan / launch
  const [planResult, setPlanResult] = useState(null);
  const [planning, setPlanning] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchResult, setLaunchResult] = useState(null);
  const [launchConfirm, setLaunchConfirm] = useState('');
  const [planError, setPlanError] = useState('');

  // Load settings on store change
  useEffect(() => {
    setSelectedProduct(null);
    setProductDetail(null);
    setSelectedImages([]);
    setPlanResult(null);
    setLaunchResult(null);
    setLaunchConfirm('');
    setPlanError('');
    if (store) api(`/api/meta/settings/${store}`).then(setSettings).catch(() => {});
  }, [store]);

  // Sync country from settings
  useEffect(() => {
    if (settings?.default_country && !country) setCountry(settings.default_country);
    if (settings?.default_budget_minor && !dailyBudget) setDailyBudget(String(settings.default_budget_minor / 100));
  }, [settings]); // eslint-disable-line react-hooks/exhaustive-deps

  // Product search with debounce
  useEffect(() => {
    clearTimeout(productDebounceRef.current);
    setProductSearching(true);
    productDebounceRef.current = setTimeout(async () => {
      if (!store) { setProductSearching(false); return; }
      try {
        const data = await api(`/api/meta/products?store=${store}&q=${encodeURIComponent(productQuery)}`);
        setProductResults(data.results || []);
      } catch { setProductResults([]); }
      setProductSearching(false);
    }, 150);
    return () => clearTimeout(productDebounceRef.current);
  }, [productQuery, store]);

  // Load product detail when product selected
  const loadDetail = useCallback(async (product, refresh = false) => {
    setLoadingDetail(true);
    try {
      const data = await api(`/api/meta/product/${store}/${product.shopify_product_id}${refresh ? '?refresh=1' : ''}`);
      setProductDetail(data);
      // Default: select first 4 images
      const imgs = (data.images || []).slice(0, 4).map((i) => i.url);
      setSelectedImages(imgs);
      if (!headline) setHeadline(data.title || '');
    } catch { setProductDetail(null); }
    setLoadingDetail(false);
  }, [store, headline]);

  async function buildPlan() {
    setPlanError('');
    setPlanResult(null);
    setLaunchResult(null);
    setLaunchConfirm('');
    setPlanning(true);
    try {
      const result = await api('/api/meta/plan', {
        method: 'POST',
        body: {
          store,
          product: productDetail ? {
            shopify_product_id: selectedProduct.shopify_product_id,
            title: productDetail.title,
            url: productDetail.url,
            currency: productDetail.currency,
          } : {},
          image_urls: selectedImages,
          interest_groups: groups,
          primary_text: primaryText || settings?.default_primary_text || '',
          headline: headline || productDetail?.title || '',
          description,
          daily_budget: parseFloat(dailyBudget) || (settings?.default_budget_minor || 9000) / 100,
          country: country || settings?.default_country || DEFAULT_COUNTRIES[store],
          gender,
        },
      });
      setPlanResult(result);
    } catch (err) {
      setPlanError(err.message || 'Plan failed.');
    }
    setPlanning(false);
  }

  async function launchCampaign() {
    if (launchConfirm !== 'LAUNCH') return;
    setLaunching(true);
    setLaunchResult(null);
    try {
      const result = await api('/api/meta/launch', {
        method: 'POST',
        body: { plan_id: planResult.plan_id, confirm: 'LAUNCH' },
      });
      setLaunchResult(result);
    } catch (err) {
      setLaunchResult({ ok: false, error: err.message || 'Launch failed.' });
    }
    setLaunching(false);
  }

  async function resumeLaunch() {
    if (!launchResult?.launch_id) return;
    setLaunching(true);
    try {
      const result = await api(`/api/meta/launch/${launchResult.launch_id}/resume`, { method: 'POST' });
      setLaunchResult(result);
    } catch (err) {
      setLaunchResult((prev) => ({ ...prev, error: err.message || 'Resume failed.' }));
    }
    setLaunching(false);
  }

  function toggleImage(url) {
    setSelectedImages((imgs) => {
      if (imgs.includes(url)) return imgs.filter((u) => u !== url);
      if (imgs.length >= 10) return imgs;
      return [...imgs, url];
    });
  }

  function copyJson() {
    if (!planResult) return;
    try { navigator.clipboard.writeText(JSON.stringify(planResult, null, 2)); } catch { /* ignore */ }
  }

  const isReady = selectedProduct && productDetail && groups.every((g) => g.length > 0) && selectedImages.length > 0;

  return (
    <div style={{ padding: '20px 24px', maxWidth: 900, fontFamily: 'inherit' }}>
      {/* Banner */}
      <div style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 6, padding: '8px 14px', fontSize: 12, color: '#8b949e', marginBottom: 20 }}>
        Everything is created <strong style={{ color: '#d29922' }}>paused</strong>. Review in Ads Manager before activating.
      </div>

      {/* Store switch + settings */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20, flexWrap: 'wrap' }}>
        {STORES.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setStore(s)}
            style={{
              background: store === s ? '#1f6feb' : '#21262d',
              border: `1px solid ${store === s ? '#1f6feb' : '#30363d'}`,
              borderRadius: 6, color: '#e6edf3', padding: '6px 14px', fontSize: 13, cursor: 'pointer',
            }}
          >
            {STORE_NAMES[s]}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setShowSettings(true)}
          title="Meta settings"
          style={{ background: '#21262d', border: '1px solid #30363d', borderRadius: 6, color: '#8b949e', padding: '6px 10px', cursor: 'pointer', fontSize: 12 }}
        >
          ⚙ Settings
        </button>
        {settings && (
          <span style={chip({
            background: settings.token_configured ? '#0f2a0f' : '#2a0f0f',
            border: `1px solid ${settings.token_configured ? '#238636' : '#f85149'}`,
            color: settings.token_configured ? '#3fb950' : '#f85149',
          })}>
            {settings.token_configured ? '● Token OK' : '● No token'}
          </span>
        )}
      </div>

      {/* Product search */}
      <section style={{ marginBottom: 20 }}>
        <div style={{ fontSize: 11, color: '#8b949e', fontWeight: 600, marginBottom: 6, textTransform: 'uppercase', letterSpacing: 1 }}>Product</div>
        <input
          value={productQuery}
          onChange={(e) => setProductQuery(e.target.value)}
          placeholder="Search products…"
          style={{
            width: '100%', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6,
            color: '#e6edf3', fontSize: 13, padding: '8px 12px',
          }}
        />
        {!selectedProduct && productResults.length > 0 && (
          <div style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 6, marginTop: 2, maxHeight: 240, overflowY: 'auto' }}>
            {productSearching && <div style={{ padding: '8px 12px', color: '#8b949e', fontSize: 12 }}>Searching…</div>}
            {productResults.map((r) => (
              <button
                key={r.shopify_product_id}
                type="button"
                onClick={() => { setSelectedProduct(r); setProductQuery(r.title); loadDetail(r); }}
                style={{
                  display: 'flex', alignItems: 'center', gap: 10, width: '100%',
                  background: 'none', border: 'none', padding: '8px 12px',
                  color: '#e6edf3', cursor: 'pointer', textAlign: 'left',
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = '#21262d'; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}
              >
                {r.image_url && <img src={`${r.image_url}?width=40`} alt="" width={32} height={32} style={{ borderRadius: 4, objectFit: 'cover', flexShrink: 0 }} />}
                <span style={{ flex: 1, fontSize: 13 }}>{r.title}</span>
                <span style={{ fontSize: 11, color: r.status === 'ACTIVE' ? '#3fb950' : '#8b949e' }}>{r.status}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Selected product card */}
      {selectedProduct && (
        <section style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 8, padding: 16, marginBottom: 20 }}>
          {loadingDetail ? (
            <div style={{ color: '#8b949e', fontSize: 13 }}>Loading product…</div>
          ) : productDetail ? (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 10 }}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 15 }}>{productDetail.title}</div>
                  <div style={{ fontSize: 12, color: '#8b949e', marginTop: 2 }}>
                    {productDetail.currency} {productDetail.price}
                    {productDetail.status !== 'ACTIVE' && (
                      <span style={{ marginLeft: 8, color: '#d29922' }}>⚠ {productDetail.status} — not live</span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => { setSelectedProduct(null); setProductDetail(null); setSelectedImages([]); setProductQuery(''); }}
                  style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: 18, lineHeight: 1 }}
                >×</button>
              </div>
              <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 6 }}>
                Select images ({selectedImages.length} selected, default first 4, max 10):
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {productDetail.images.map((img) => {
                  const selected = selectedImages.includes(img.url);
                  return (
                    <button
                      key={img.url}
                      type="button"
                      onClick={() => toggleImage(img.url)}
                      title={img.alt || img.url}
                      style={{
                        padding: 2, background: 'none', cursor: 'pointer',
                        border: `2px solid ${selected ? '#1f6feb' : '#30363d'}`,
                        borderRadius: 6, opacity: selected ? 1 : 0.5,
                      }}
                    >
                      <img src={img.thumb} alt={img.alt || ''} width={60} height={60} style={{ display: 'block', borderRadius: 4, objectFit: 'cover' }} />
                    </button>
                  );
                })}
              </div>
              {productDetail.url && (
                <div style={{ fontSize: 11, color: '#8b949e', marginTop: 8, wordBreak: 'break-all' }}>
                  Product URL: <a href={productDetail.url} target="_blank" rel="noopener noreferrer" style={{ color: '#58a6ff' }}>{productDetail.url}</a>
                </div>
              )}
            </>
          ) : (
            <div style={{ color: '#f85149', fontSize: 13 }}>Failed to load product detail.</div>
          )}
        </section>
      )}

      {/* Interest groups */}
      <section style={{ marginBottom: 20 }}>
        <div style={{ fontSize: 11, color: '#8b949e', fontWeight: 600, marginBottom: 8, textTransform: 'uppercase', letterSpacing: 1 }}>Interest Groups (one ad set each)</div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {groups.map((g, i) => (
            <InterestGroupInput
              key={i}
              label={`Group ${i + 1}`}
              store={store}
              interests={g}
              onChange={(next) => setGroups((gs) => { const copy = [...gs]; copy[i] = next; return copy; })}
            />
          ))}
        </div>
      </section>

      {/* Copy + budget */}
      <section style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 8, padding: 16, marginBottom: 20 }}>
        <div style={{ fontSize: 11, color: '#8b949e', fontWeight: 600, marginBottom: 12, textTransform: 'uppercase', letterSpacing: 1 }}>Copy & Settings</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <label style={{ gridColumn: '1 / -1' }}>
            <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 3 }}>Primary Text *</div>
            <textarea
              value={primaryText}
              placeholder={settings?.default_primary_text || 'Write primary text…'}
              onChange={(e) => setPrimaryText(e.target.value)}
              rows={3}
              style={{ width: '100%', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, color: '#e6edf3', fontSize: 13, padding: '6px 10px', resize: 'vertical' }}
            />
          </label>
          <label>
            <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 3 }}>Headline (≤40 chars)</div>
            <input
              value={headline}
              placeholder={productDetail?.title || 'Product title…'}
              onChange={(e) => setHeadline(e.target.value)}
              maxLength={40}
              style={{ width: '100%', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, color: '#e6edf3', fontSize: 13, padding: '6px 10px' }}
            />
          </label>
          <label>
            <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 3 }}>Description</div>
            <input
              value={description}
              placeholder={settings?.default_description || ''}
              onChange={(e) => setDescription(e.target.value)}
              style={{ width: '100%', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, color: '#e6edf3', fontSize: 13, padding: '6px 10px' }}
            />
          </label>
          <label>
            <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 3 }}>Daily Budget ({productDetail?.currency || 'USD'})</div>
            <input
              type="number"
              value={dailyBudget}
              min={1}
              step={0.01}
              placeholder="90.00"
              onChange={(e) => setDailyBudget(e.target.value)}
              style={{ width: '100%', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, color: '#e6edf3', fontSize: 13, padding: '6px 10px' }}
            />
          </label>
          <label>
            <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 3 }}>Country</div>
            <input
              value={country}
              placeholder="US"
              maxLength={2}
              onChange={(e) => setCountry(e.target.value.toUpperCase())}
              style={{ width: '100%', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, color: '#e6edf3', fontSize: 13, padding: '6px 10px' }}
            />
          </label>
          <label>
            <div style={{ fontSize: 11, color: '#8b949e', marginBottom: 3 }}>Gender</div>
            <select
              value={gender}
              onChange={(e) => setGender(e.target.value)}
              style={{ width: '100%', background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, color: '#e6edf3', fontSize: 13, padding: '6px 10px' }}
            >
              <option value="all">All</option>
              <option value="male">Male</option>
              <option value="female">Female</option>
            </select>
          </label>
        </div>
      </section>

      {/* Preview button */}
      <button
        type="button"
        onClick={buildPlan}
        disabled={planning || !isReady}
        style={{
          background: '#238636', border: 'none', borderRadius: 6, color: '#fff',
          padding: '10px 20px', fontSize: 14, cursor: (planning || !isReady) ? 'not-allowed' : 'pointer',
          opacity: (planning || !isReady) ? 0.6 : 1, marginBottom: 16,
        }}
      >
        {planning ? 'Building plan…' : 'Preview Campaign'}
      </button>

      {!isReady && (
        <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 16 }}>
          {!selectedProduct && '① Select a product. '}
          {selectedProduct && selectedImages.length === 0 && '② Select at least one image. '}
          {groups.some((g) => g.length === 0) && '③ Add interests to all 3 groups. '}
        </div>
      )}

      {planError && (
        <div style={{ background: '#2a0f0f', border: '1px solid #f85149', borderRadius: 6, padding: '10px 14px', color: '#f85149', fontSize: 13, marginBottom: 16 }}>
          {planError}
        </div>
      )}

      {/* Plan card */}
      {planResult && !launchResult && (
        <section style={{ background: '#161b22', border: '1px solid #30363d', borderRadius: 8, padding: 16, marginBottom: 20 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <strong style={{ fontSize: 14 }}>Campaign Plan</strong>
            <button type="button" onClick={copyJson} style={{ background: '#21262d', border: '1px solid #30363d', borderRadius: 4, color: '#8b949e', padding: '4px 10px', fontSize: 11, cursor: 'pointer' }}>
              Copy JSON
            </button>
          </div>
          <div style={{ fontSize: 13, lineHeight: 1.8 }}>
            <div><span style={{ color: '#8b949e' }}>Campaign:</span> {planResult.summary?.campaignName}</div>
            <div><span style={{ color: '#8b949e' }}>Budget:</span> {planResult.summary?.dailyBudget}</div>
            <div><span style={{ color: '#8b949e' }}>Country:</span> {planResult.summary?.country} · <span style={{ color: '#8b949e' }}>Gender:</span> {planResult.summary?.gender}</div>
            <div><span style={{ color: '#8b949e' }}>Ads:</span> {planResult.ad_count} ({planResult.image_count} images × 3 ad sets)</div>
          </div>
          {(planResult.summary?.interestGroups || []).map((g, i) => (
            <div key={i} style={{ marginTop: 6, fontSize: 12, color: '#8b949e' }}>Group {i + 1}: {g}</div>
          ))}
          <div style={{ marginTop: 10, fontSize: 12, color: '#8b949e', wordBreak: 'break-all' }}>
            URL: {planResult.summary?.productUrlWithUtmExample}
          </div>
          {(planResult.warnings || []).map((w, i) => (
            <div key={i} style={{ marginTop: 6, color: '#d29922', fontSize: 12 }}>⚠ {w}</div>
          ))}

          {/* Selected image thumbnails */}
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 12 }}>
            {selectedImages.map((url) => (
              <img key={url} src={`${url}?width=60`} alt="" width={50} height={50} style={{ borderRadius: 4, objectFit: 'cover' }} />
            ))}
          </div>

          {/* Launch section */}
          <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid #21262d' }}>
            <div style={{ fontSize: 12, color: '#8b949e', marginBottom: 8 }}>
              Type <strong>LAUNCH</strong> to create everything paused in Meta Ads Manager.
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                value={launchConfirm}
                onChange={(e) => setLaunchConfirm(e.target.value)}
                placeholder="LAUNCH"
                style={{
                  background: '#0d1117', border: '1px solid #30363d', borderRadius: 6,
                  color: '#e6edf3', fontSize: 13, padding: '6px 10px', width: 120,
                }}
              />
              <button
                type="button"
                onClick={launchCampaign}
                disabled={launching || launchConfirm !== 'LAUNCH'}
                style={{
                  background: '#6e40c9', border: 'none', borderRadius: 6, color: '#fff',
                  padding: '8px 18px', fontSize: 13, cursor: (launching || launchConfirm !== 'LAUNCH') ? 'not-allowed' : 'pointer',
                  opacity: (launching || launchConfirm !== 'LAUNCH') ? 0.6 : 1,
                }}
              >
                {launching ? 'Launching…' : 'Launch (paused)'}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Launch result */}
      {launchResult && (
        <section style={{
          background: launchResult.ok ? '#0f2a0f' : '#2a0f0f',
          border: `1px solid ${launchResult.ok ? '#238636' : '#f85149'}`,
          borderRadius: 8, padding: 16, marginBottom: 20,
        }}>
          {launchResult.ok ? (
            <>
              <div style={{ fontWeight: 600, color: '#3fb950', marginBottom: 8 }}>Launch complete — everything is paused.</div>
              <div style={{ fontSize: 12, lineHeight: 1.8, color: '#e6edf3' }}>
                <div>Campaign: {launchResult.campaign_id}</div>
                <div>Ad sets: {(launchResult.adset_ids || []).join(', ')}</div>
                <div>Ads: {(launchResult.ad_ids || []).length} created</div>
              </div>
              {launchResult.ads_manager_url && (
                <a
                  href={launchResult.ads_manager_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ display: 'inline-block', marginTop: 10, background: '#238636', borderRadius: 6, color: '#fff', padding: '7px 14px', fontSize: 13, textDecoration: 'none' }}
                >
                  Open in Ads Manager →
                </a>
              )}
            </>
          ) : (
            <>
              <div style={{ fontWeight: 600, color: '#f85149', marginBottom: 8 }}>
                {launchResult.launch_id ? 'Partial failure — some objects were created.' : 'Launch failed.'}
              </div>
              <div style={{ fontSize: 12, color: '#e6edf3', marginBottom: 8 }}>{launchResult.error}</div>
              {launchResult.launch_id && (
                <button
                  type="button"
                  onClick={resumeLaunch}
                  disabled={launching}
                  style={{ background: '#d29922', border: 'none', borderRadius: 6, color: '#000', padding: '7px 14px', fontSize: 13, cursor: launching ? 'not-allowed' : 'pointer' }}
                >
                  {launching ? 'Resuming…' : 'Resume'}
                </button>
              )}
            </>
          )}
          {/* Progress steps */}
          {(launchResult.progress || []).map((step) => (
            <div key={step.step} style={{ marginTop: 4, fontSize: 12, color: step.status === 'done' ? '#3fb950' : '#f85149' }}>
              {step.status === 'done' ? '✓' : '✗'} {step.step}
            </div>
          ))}
        </section>
      )}

      {/* Settings drawer */}
      {showSettings && (
        <SettingsDrawer
          store={store}
          storeName={STORE_NAMES[store]}
          defaultCountry={DEFAULT_COUNTRIES[store]}
          settings={settings}
          onSave={(saved) => { setSettings(saved); setShowSettings(false); }}
          onClose={() => setShowSettings(false)}
        />
      )}
    </div>
  );
}
