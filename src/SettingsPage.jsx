import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner, Field } from './ui.jsx';
import { BackgroundPicker } from './ProductPanel.jsx';
import { StoreSetupPage } from './StoreSetupPage.jsx';
import { resetStoresCache } from './useStores.js';

const ZONES = (() => { try { return Intl.supportedValuesOf('timeZone'); } catch { return []; } })();
const zonesWith = (...extra) => [...new Set([...ZONES, 'UTC', ...extra.filter(Boolean)])].sort();

function slugify(text) {
  return String(text || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

function StoreRulesSection({ slug }) {
  const [rules, setRules] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api(`/api/v2/store-rules/${slug}`).then((d) => setRules(d.rules)).catch(() => {});
  }, [slug]);

  if (!rules) return null;

  function set(key, value) {
    setRules((r) => ({ ...r, [key]: value }));
  }

  async function save() {
    setBusy(true);
    try {
      const d = await api(`/api/v2/store-rules/${slug}`, { method: 'PATCH', body: rules });
      setRules(d.rules);
    } catch {}
    setBusy(false);
  }

  return (
    <>
      <p className="sheet-group">Import v2 Rules</p>
      <div className="sheet-grid">
        <label title="Language code for copy (en, en-GB, de)">Language<input value={rules.language} onChange={(e) => set('language', e.target.value)} /></label>
        <label title="Size system for shoe charts">Size system<select value={rules.size_system} onChange={(e) => set('size_system', e.target.value)}>{['US', 'UK', 'EU'].map((s) => <option key={s}>{s}</option>)}</select></label>
        <label title="Shopify option name for size on shoes">Size label<input value={rules.size_option_label} onChange={(e) => set('size_option_label', e.target.value)} /></label>
        <label title="Shopify option name for colour">Colour label<input value={rules.color_option_label} onChange={(e) => set('color_option_label', e.target.value)} /></label>
        <label title="Default crop aspect">Aspect<input value={rules.default_aspect} onChange={(e) => set('default_aspect', e.target.value)} /></label>
        <label title="Confidence needed for the Ready lane">Threshold<input type="number" step="0.01" min="0" max="1" value={rules.ready_threshold} onChange={(e) => set('ready_threshold', e.target.value)} /></label>
        <label title="AI Picks target per week">Picks/wk<input type="number" step="1" min="0" value={rules.picks_per_week} onChange={(e) => set('picks_per_week', e.target.value)} /></label>
        <label title="Number of lifestyle shots for home/generic">Lifestyle<input type="number" step="1" min="0" max="5" value={rules.lifestyle_count} onChange={(e) => set('lifestyle_count', e.target.value)} /></label>
        <label title="Stock set on every variant at push">Stock<input type="number" step="1" min="0" value={rules.default_stock ?? 300} onChange={(e) => set('default_stock', e.target.value)} /></label>
        <label title="Sales channels for new drafts">Channels<input value={rules.default_channels || 'Online Store, Point of Sale, Shop, Google & YouTube'} onChange={(e) => set('default_channels', e.target.value)} /></label>
      </div>
      <button className="btn" type="button" disabled={busy} onClick={save}>Save rules</button>
    </>
  );
}

function LearnedRulesSection({ slug }) {
  const [rules, setRules] = useState([]);

  useEffect(() => {
    api(`/api/v2/learn-rules/${slug}`).then((d) => setRules(d.rules || [])).catch(() => {});
  }, [slug]);

  async function toggle(id, active) {
    try {
      await api(`/api/v2/learn-rules/${id}`, { method: 'PATCH', body: { active } });
      setRules((r) => r.map((rule) => rule.id === id ? { ...rule, active: active ? 1 : 0 } : rule));
    } catch {}
  }

  async function remove(id) {
    try {
      await api(`/api/v2/learn-rules/${id}`, { method: 'DELETE' });
      setRules((r) => r.filter((rule) => rule.id !== id));
    } catch {}
  }

  if (!rules.length) return null;

  return (
    <>
      <p className="sheet-group">Learned Rules</p>
      <div className="iv2-rules-list">
        {rules.map((rule) => (
          <div key={rule.id} className="iv2-rule-row">
            <label className="iv2-rule-toggle">
              <input type="checkbox" checked={rule.active === 1} onChange={(e) => toggle(rule.id, e.target.checked)} />
            </label>
            <span className="iv2-rule-text">{rule.text}</span>
            <span className="iv2-rule-meta">{rule.kind} · {rule.scope} · {rule.hits} hits</span>
            <button type="button" className="iv2-rule-del" onClick={() => remove(rule.id)}>×</button>
          </div>
        ))}
      </div>
    </>
  );
}

function StoreSheet({ store, draft, patch, onSaved, onError, busy }) {
  const [shopTest, setShopTest] = useState(null);

  function set(key, value) {
    patch({ [key]: value });
  }

  async function testShopify() {
    if (busy) return;
    setShopTest(null);
    try {
      await onSaved();
      const result = await api(`/api/stores/${store.slug}/shopify/test`);
      setShopTest(result);
    } catch (err) {
      onError(err.message);
    }
  }

  return (
    <fieldset className="sheet" id={`sheet-${store.slug}`}>
      <legend>{store.name}{store.launch_active ? ' · Launch' : ''} · <a href={`#settings/setup/${store.slug}`}>Setup</a></legend>
      <p className="sheet-group">Pricing</p>
      <div className="sheet-grid">
        <label title="Shop market">Market<select value={draft.market} onChange={(event) => set('market', event.target.value)}>{['US', 'CA', 'UK', 'DE'].map((code) => <option key={code}>{code}</option>)}</select></label>
        <label title="Store currency">Currency<select value={draft.currency} onChange={(event) => set('currency', event.target.value)}>{['USD', 'CAD', 'GBP', 'EUR'].map((code) => <option key={code}>{code}</option>)}</select></label>
        <label title="How many CNY buy one unit of the store currency. Manual. Not used for import pricing (fixed 6.858 CNY/USD plus fixed USD→GBP/EUR rates); feeds old desk/candidate maths only.">FX CNY<input type="number" step="0.01" min="0.01" value={draft.cny_per_currency} onChange={(event) => set('cny_per_currency', event.target.value)} /></label>
        <label title="Date the FX rate was last saved">FX updated<input value={store.fx_updated_at || '—'} readOnly /></label>
        <label title="Landed shipping estimate in store currency">Shipping<input type="number" step="0.01" min="0" value={draft.shipping_local} onChange={(event) => set('shipping_local', event.target.value)} /></label>
        <label title="Percent of the converted product cost">Duty %<input type="number" step="0.1" min="0" value={draft.duty_pct} onChange={(event) => set('duty_pct', event.target.value)} /></label>
        <label title="Added inside the landed COGS percent">VAT %<input type="number" step="0.1" min="0" value={draft.vat_pct} onChange={(event) => set('vat_pct', event.target.value)} /></label>
        <label title="Blank uses charm pricing: x4.99 or x9.99 nearest 33.5% COGS">COGS %<input type="number" step="0.1" min="5" max="80" value={draft.cogs_target_pct} placeholder="auto" onChange={(event) => set('cogs_target_pct', event.target.value)} /></label>
        <label title="Higher percent, lower price, until the end date">Launch COGS %<input type="number" step="0.1" min="5" max="80" value={draft.launch_cogs_pct} placeholder="off" onChange={(event) => set('launch_cogs_pct', event.target.value)} /></label>
        <p className="span-2 muted" style={{ fontSize: '11px', margin: '0 0 4px' }}>Existing Review listings update on Save, unless the price was typed by hand; new imports use the new % automatically.</p>
        <label title="Launch pricing stops after this date">Launch ends<input type="date" value={draft.launch_until} onChange={(event) => set('launch_until', event.target.value)} /></label>
        <label title="Suggested price will not go below this">Floor<input type="number" step="0.01" min="0" value={draft.price_floor} onChange={(event) => set('price_floor', event.target.value)} /></label>
        <label title="0 is off. Above 1 sets compare-at">Compare-at ×<input type="number" step="0.1" min="0" max="5" value={draft.compare_at_multiplier} onChange={(event) => set('compare_at_multiplier', event.target.value)} /></label>
        <label title="AI Picks per week before +50">Weekly quota<input type="number" step="1" min="1" value={draft.pick_quota} onChange={(event) => set('pick_quota', event.target.value)} /></label>
        <label title="Weeks ahead. Next season can be labeled Ahead">Lead weeks<input type="number" step="1" min="0" max="52" value={draft.pick_lead_weeks} onChange={(event) => set('pick_lead_weeks', event.target.value)} /></label>
        <label title="COGS % above this blocks an Active push (5–90). Default 45">Ready max COGS %<input type="number" step="0.1" min="5" max="90" value={draft.ready_max_cogs_pct} onChange={(event) => set('ready_max_cogs_pct', event.target.value)} /></label>
        <label title="Max Active pushes via MCP per day. 0 disables MCP active pushes (0–200). Default 20">MCP active cap<input type="number" step="1" min="0" max="200" value={draft.daily_active_cap} onChange={(event) => set('daily_active_cap', event.target.value)} /></label>
      </div>
      <p className="sheet-group">Fees</p>
      <div className="sheet-grid">
        <label title="Percent of the selling price. Default 2.9">Card %<input type="number" step="0.1" min="0" value={draft.payment_fee_pct} onChange={(event) => set('payment_fee_pct', event.target.value)} /></label>
        <label title="Fixed card fee in store currency. Default 0.30">Card fixed<input type="number" step="0.01" min="0" value={draft.payment_fee_fixed} onChange={(event) => set('payment_fee_fixed', event.target.value)} /></label>
        <label title="Extra percent of price. Default 0">Platform %<input type="number" step="0.1" min="0" value={draft.platform_fee_pct} onChange={(event) => set('platform_fee_pct', event.target.value)} /></label>
      </div>
      <p className="sheet-group">Listing</p>
      <div className="sheet-grid">
        <label title="Curated supplier photos kept. Default 7">Image cap<input type="number" step="1" min="1" max="24" value={draft.listing_image_cap} onChange={(event) => set('listing_image_cap', event.target.value)} /></label>
        <label title="Titles and descriptions written, then the best is kept. Default 3">Copy alts<input type="number" step="1" min="1" max="5" value={draft.copy_candidates} onChange={(event) => set('copy_candidates', event.target.value)} /></label>
        <label title="Intake listing calls. Default 1">Intake N<input type="number" step="1" min="1" max="5" value={draft.intake_copy_n} onChange={(event) => set('intake_copy_n', event.target.value)} /></label>
        <label title="Kie images per product. Default 2">Gen images<input type="number" step="1" min="1" max="4" value={draft.generated_image_count} onChange={(event) => set('generated_image_count', event.target.value)} /></label>
        <div className="span-4 bg-setting"><span>Default background</span><BackgroundPicker value={draft.background_key || 'studio-white'} onChange={(key) => set('background_key', key)} /></div>
        <label className="check" title="Kie generates images for intake when this is on">
          <input type="checkbox" checked={draft.generate_images} onChange={(event) => set('generate_images', event.target.checked)} />
          Generate images
        </label>
        <label className="check" title="Vision checks each generated photo. Off by default.">
          <input type="checkbox" checked={Boolean(draft.photo_qa)} onChange={(event) => set('photo_qa', event.target.checked)} />
          Photo QA
        </label>
        <label className="check" title="Intake publishes a Shopify draft when the token is saved">
          <input type="checkbox" checked={draft.auto_approve} onChange={(event) => set('auto_approve', event.target.checked)} />
          Auto-approve
        </label>
        <label title="Tracked on Shopify. Out-of-stock supplier variants are skipped. Default 300">Inventory<input type="number" step="1" min="0" value={draft.inventory_qty} onChange={(event) => set('inventory_qty', event.target.value)} /></label>
      </div>
      <p className="sheet-group">Connect Shopify</p>
      <div className="sheet-grid">
        <label className="span-2" title="myshopify.com host, or the shop handle">Shop domain<input value={draft.shopify_domain} placeholder="shop.myshopify.com" onChange={(event) => set('shopify_domain', event.target.value)} /></label>
        <label className="span-2" title={store.shopify_client_id_set ? 'A client id is saved. Leave blank to keep it. The saved value is never shown.' : 'Dev Dashboard client id. Saved encrypted. Never shown again.'}>
          Client id
          <input type="password" autoComplete="off" value={draft.shopify_client_id} placeholder={store.shopify_client_id_set ? 'Set' : 'Not set'} onChange={(event) => set('shopify_client_id', event.target.value)} />
        </label>
        <label className="span-2" title={store.shopify_client_secret_set ? 'A client secret is saved. Leave blank to keep it. The saved value is never shown.' : 'Dev Dashboard client secret. Saved encrypted. Never shown again.'}>
          Client secret
          <input type="password" autoComplete="off" value={draft.shopify_client_secret} placeholder={store.shopify_client_secret_set ? 'Set' : 'Not set'} onChange={(event) => set('shopify_client_secret', event.target.value)} />
        </label>
        <label className="span-2" title={store.access_token_set ? 'A static token is saved. Leave blank to keep it. Used only when client credentials are empty.' : 'Optional. A static Admin API token, used only when the client id and secret are empty.'}>
          Static token
          <input type="password" autoComplete="off" value={draft.access_token} placeholder={store.access_token_set ? 'Set' : 'Not set'} onChange={(event) => set('access_token', event.target.value)} />
        </label>
      </div>
      <div className="sheet-row">
        <button type="button" disabled={busy} onClick={testShopify}>Test</button>
        {shopTest?.ok ? (
          <span>{shopTest.shop_name} · {shopTest.currency} · {shopTest.product_count} products{shopTest.missing_scopes?.length ? ` · Missing: ${shopTest.missing_scopes.join(', ')}` : ' · Scopes ok'}</span>
        ) : (shopTest?.error ? <span>{shopTest.error}</span> : null)}
      </div>
      {store.access_token_set ? (
        <label className="check" title="Clears the saved token">
          <input type="checkbox" checked={draft.clear_access_token} onChange={(event) => set('clear_access_token', event.target.checked)} />
          Remove token
        </label>
      ) : null}
      <div className="sheet-row">
        <span>Ending</span>
        {['none', '.99', '.95', 'whole'].map((ending) => (
          <button key={ending} type="button" className={draft.price_ending === ending ? 'on' : ''} onClick={() => set('price_ending', ending)}>{ending}</button>
        ))}
      </div>
      <div className="sheet-row">
        <span>Sells</span>
        {['women', 'men', 'home', 'misc'].map((dept) => (
          <button
            key={dept}
            type="button"
            className={draft.pick_departments.includes(dept) ? 'on' : ''}
            onClick={() => set('pick_departments', draft.pick_departments.includes(dept) ? draft.pick_departments.filter((item) => item !== dept) : [...draft.pick_departments, dept])}
          >
            {dept}
          </button>
        ))}
      </div>
      <StoreRulesSection slug={store.slug} />
      <LearnedRulesSection slug={store.slug} />
    </fieldset>
  );
}

function sheetDraft(store) {
  return {
    market: store.market,
    currency: store.currency,
    cny_per_currency: store.cny_per_currency,
    shipping_local: store.shipping_local,
    duty_pct: store.duty_pct,
    vat_pct: store.vat_pct,
    cogs_target_pct: store.cogs_target_pct ?? '',
    launch_cogs_pct: store.launch_cogs_pct ?? '',
    launch_until: store.launch_until || '',
    price_ending: store.price_ending || 'none',
    price_floor: store.price_floor || 0,
    compare_at_multiplier: store.compare_at_multiplier || 0,
    pick_quota: store.pick_quota || 100,
    pick_lead_weeks: store.pick_lead_weeks ?? 12,
    ready_max_cogs_pct: store.ready_max_cogs_pct ?? 45,
    daily_active_cap: store.daily_active_cap ?? 20,
    pick_departments: store.pick_departments || ['women', 'men', 'home', 'misc'],
    payment_fee_pct: store.payment_fee_pct,
    payment_fee_fixed: store.payment_fee_fixed,
    platform_fee_pct: store.platform_fee_pct,
    listing_image_cap: store.listing_image_cap ?? 7,
    copy_candidates: store.copy_candidates ?? 3,
    intake_copy_n: store.intake_copy_n ?? 1,
    generated_image_count: store.generated_image_count ?? 2,
    generate_images: Boolean(store.generate_images),
    photo_qa: Boolean(store.photo_qa),
    auto_approve: Boolean(store.auto_approve),
    background_key: store.background_key || '',
    inventory_qty: store.inventory_qty ?? 300,
    shopify_domain: store.shopify_domain || store.shop_domain || '',
    shopify_client_id: '',
    shopify_client_secret: '',
    access_token: '',
    clear_access_token: false,
  };
}

function storeDraft(store) {
  return {
    ...sheetDraft(store),
    name: store.name,
    niche: store.niche,
    language: store.language,
  };
}

function storeSaveBody(draft) {
  return {
    name: draft.name,
    niche: draft.niche,
    market: draft.market,
    language: draft.language,
    currency: draft.currency,
    currency_symbol: draft.currency_symbol,
    shopify_domain: draft.shopify_domain,
    shipping_local: Number(draft.shipping_local),
    duty_pct: Number(draft.duty_pct),
    vat_pct: Number(draft.vat_pct),
    cny_per_currency: Number(draft.cny_per_currency),
    payment_fee_pct: Number(draft.payment_fee_pct),
    payment_fee_fixed: Number(draft.payment_fee_fixed),
    platform_fee_pct: Number(draft.platform_fee_pct),
    inventory_qty: Number(draft.inventory_qty),
    listing_image_cap: Number(draft.listing_image_cap),
    copy_candidates: Number(draft.copy_candidates),
    cogs_target_pct: draft.cogs_target_pct === '' || draft.cogs_target_pct == null ? '' : Number(draft.cogs_target_pct),
    launch_cogs_pct: draft.launch_cogs_pct === '' ? null : Number(draft.launch_cogs_pct),
    launch_until: draft.launch_until,
    price_floor: Number(draft.price_floor),
    compare_at_multiplier: Number(draft.compare_at_multiplier),
    pick_quota: Number(draft.pick_quota),
    pick_lead_weeks: Number(draft.pick_lead_weeks),
    pick_departments: draft.pick_departments,
    price_ending: draft.price_ending,
    auto_approve: draft.auto_approve,
    generate_images: draft.generate_images,
    photo_qa: draft.photo_qa,
    background_key: draft.background_key,
    intake_copy_n: Number(draft.intake_copy_n),
    generated_image_count: Number(draft.generated_image_count),
    ...(draft.shopify_client_id?.trim() ? { shopify_client_id: draft.shopify_client_id.trim() } : {}),
    ...(draft.shopify_client_secret?.trim() ? { shopify_client_secret: draft.shopify_client_secret.trim() } : {}),
    ...(draft.access_token?.trim() ? { access_token: draft.access_token.trim() } : {}),
    ...(draft.clear_access_token ? { clear_access_token: true } : {}),
  };
}

export function SettingsPage({ route = [] } = {}) {
  const [settings, setSettings] = useState(null);
  const [stores, setStores] = useState([]);
  const [drafts, setDrafts] = useState({});
  const [defaults, setDefaults] = useState({});
  const [secrets, setSecrets] = useState({ gemini: '', vertex: '', openai: '', serviceAccount: '', anthropic: '' });
  const [clear, setClear] = useState({ gemini: false, vertex: false, openai: false, serviceAccount: false, anthropic: false });
  const [claudeModel, setClaudeModel] = useState('claude-opus-5-6');
  const [waitHours, setWaitHours] = useState('24');
  const [tests, setTests] = useState({});
  const [model, setModel] = useState('gemini-2.5-flash');
  const [imageModel, setImageModel] = useState('gemini-2.5-flash-image');
  const [project, setProject] = useState('');
  const [location, setLocation] = useState('us-central1');
  const [baseUrl, setBaseUrl] = useState('');
  const [newShop, setNewShop] = useState({ slug: '', name: '', market: 'US', shop_domain: '', client_id: '', client_secret: '' });
  const [slugTouched, setSlugTouched] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [tokens, setTokens] = useState([]);
  const [tokenName, setTokenName] = useState('');
  const [freshToken, setFreshToken] = useState('');
  const [requoteResults, setRequoteResults] = useState({});
  const [fxStatus, setFxStatus] = useState(null);
  const [costRefresh, setCostRefresh] = useState({});

  async function load() {
    const [settingsData, storeData] = await Promise.all([api('/api/settings'), api('/api/stores')]);
    setSettings(settingsData.settings);
    setStores(storeData.stores);
    api('/api/fx-rates').then(setFxStatus).catch(() => {});
    setDefaults(storeData.market_defaults);
    setDrafts(Object.fromEntries(storeData.stores.map((store) => [store.slug, storeDraft(store)])));
    setModel(settingsData.settings.gemini_model);
    setImageModel(settingsData.settings.kie_model || 'nano-banana-2-1');
    setProject(settingsData.settings.vertex_project);
    setLocation(settingsData.settings.vertex_location);
    setBaseUrl(settingsData.settings.public_base_url || '');
    setClaudeModel(settingsData.settings.claude_model || 'claude-opus-5-6');
    setWaitHours(String(settingsData.settings.claude_copy_wait_hours ?? 24));
    setSecrets({ gemini: '', vertex: '', openai: '', serviceAccount: '', anthropic: '' });
    setClear({ gemini: false, vertex: false, openai: false, serviceAccount: false, anthropic: false });
  }

  async function saveCopyQueue(body, done) {
    setBusy('copy-queue');
    setError('');
    setNotice('');
    try {
      const data = await api('/api/settings', { method: 'PUT', body });
      setSettings(data.settings);
      setWaitHours(String(data.settings.claude_copy_wait_hours ?? 24));
      setNotice(data.warnings?.[0] || done);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function releaseWaiting() {
    setBusy('copy-queue');
    setError('');
    try {
      const data = await api('/api/copy-queue/release', { method: 'POST', body: {} });
      setNotice(`${data.released} sent to Vertex.`);
      const fresh = await api('/api/settings');
      setSettings(fresh.settings);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function saveReportingTz(zone) {
    setBusy('reporting-tz');
    setError('');
    setNotice('');
    try {
      const data = await api('/api/settings', { method: 'PUT', body: { reporting_tz: zone } });
      setSettings(data.settings);
      setNotice(data.warnings?.[0] || 'Saved.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function toggleClaude(next) {
    setBusy('claude');
    setError('');
    setNotice('');
    try {
      const data = await api('/api/settings', { method: 'PUT', body: { claude_copy_enabled: next } });
      setSettings(data.settings);
      setNotice(data.warnings?.[0] || (next ? 'Claude now writes copy for all new imports.' : 'Copy is back on Vertex.'));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
    api('/api/plugin-tokens').then((data) => setTokens(data.tokens || [])).catch(() => {});
  }, []);

  function patchDraft(slug, partial) {
    setDrafts((current) => ({ ...current, [slug]: { ...current[slug], ...partial } }));
  }

  async function saveKeys(event) {
    event.preventDefault();
    setBusy('keys');
    setError('');
    setNotice('');
    const body = {
      gemini_model: model,
      kie_image_model: imageModel,
      vertex_project: project,
      vertex_location: location,
      public_base_url: baseUrl,
    };
    if (settings?.claude_model_source !== 'env' && claudeModel) body.claude_model = claudeModel;
    if (secrets.anthropic) body.anthropic_api_key = secrets.anthropic;
    if (clear.anthropic) body.clear_anthropic_api_key = true;
    if (secrets.gemini) body.gemini_api_key = secrets.gemini;
    if (secrets.vertex) body.vertex_api_key = secrets.vertex;
    if (secrets.openai) body.openai_api_key = secrets.openai;
    if (secrets.serviceAccount) body.vertex_service_account_json = secrets.serviceAccount;
    if (clear.gemini) body.clear_gemini_api_key = true;
    if (clear.vertex) body.clear_vertex_api_key = true;
    if (clear.openai) body.clear_openai_api_key = true;
    if (clear.serviceAccount) body.clear_vertex_service_account = true;
    try {
      const data = await api('/api/settings', { method: 'PUT', body });
      setSettings(data.settings);
      setNotice(data.warnings?.[0] || 'Keys saved.');
      setSecrets({ gemini: '', vertex: '', openai: '', serviceAccount: '', anthropic: '' });
      setClear({ gemini: false, vertex: false, openai: false, serviceAccount: false, anthropic: false });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function rotate() {
    setBusy('rotate');
    setError('');
    try {
      const data = await api('/api/settings', { method: 'PUT', body: { rotate_bot_key: true } });
      setSettings(data.settings);
      setNotice('New bot key saved. Update the bots that call this desk.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function copyKey() {
    const value = settings?.bot_api_key;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setNotice('Bot key copied.');
    } catch {
      setNotice('Clipboard blocked. Select the key and copy it.');
    }
  }

  async function saveStore(slug) {
    setBusy(slug);
    setError('');
    setNotice('');
    setRequoteResults((r) => ({ ...r, [slug]: null }));
    const draft = drafts[slug];
    const body = storeSaveBody(draft);
    try {
      await api(`/api/stores/${slug}`, { method: 'PUT', body });
      setNotice(`${draft.name} saved.`);
      await load();
      // Trigger requote to get feedback on how many listings were re-priced
      try {
        const rq = await api(`/api/stores/${slug}/requote`, { method: 'POST', body: {} });
        if (rq.requote) setRequoteResults((r) => ({ ...r, [slug]: rq.requote }));
      } catch { /* non-critical */ }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function runRequote(slug) {
    setBusy(`requote-${slug}`);
    setError('');
    try {
      const rq = await api(`/api/stores/${slug}/requote`, { method: 'POST', body: {} });
      if (rq.requote) setRequoteResults((r) => ({ ...r, [slug]: rq.requote }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function refreshFxRate() {
    setBusy('fx-refresh');
    setError('');
    try {
      const status = await api('/api/fx-rates/refresh', { method: 'POST', body: {} });
      setFxStatus(status);
      setNotice('FX rate refreshed.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function runCostRefresh(slug, dry) {
    setBusy(`cost-refresh-${slug}`);
    setError('');
    setCostRefresh((r) => ({ ...r, [slug]: null }));
    try {
      const result = await api(`/api/stores/${slug}/refresh-shopify-costs`, { method: 'POST', body: { dry_run: dry } });
      setCostRefresh((r) => ({ ...r, [slug]: result }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  function requoteNotice(rq) {
    if (!rq) return null;
    const { requoted, skipped, active_pct, launch, launch_until } = rq;
    if (launch) {
      return `Launch COGS ${active_pct}% is active until ${launch_until}, so it's used instead of the base COGS %.`;
    }
    if (!requoted && !skipped) return null;
    const parts = [`Re-priced ${requoted} listing${requoted !== 1 ? 's' : ''} to ${active_pct}%`];
    const sk = skipped || {};
    const skParts = [];
    if (sk.manual > 0) skParts.push(`${sk.manual} typed price${sk.manual !== 1 ? 's' : ''}`);
    if (sk.no_cost > 0) skParts.push(`${sk.no_cost} with no cost`);
    if (skParts.length) parts.push(`skipped ${skParts.join(', ')}`);
    return parts.join(' · ');
  }

  async function addShop(event) {
    event.preventDefault();
    setBusy('new');
    setError('');
    try {
      const { shop_domain, client_id, client_secret, ...draft } = newShop;
      draft.slug = draft.slug || slugify(draft.name);
      await api('/api/stores', { method: 'POST', body: draft });
      if (shop_domain.trim()) {
        await api(`/api/stores/${draft.slug}/shopify`, { method: 'PUT', body: { shop_domain: shop_domain.trim(), client_id, client_secret } });
      }
      setNewShop({ slug: '', name: '', market: 'US', shop_domain: '', client_id: '', client_secret: '' });
      setSlugTouched(false);
      resetStoresCache();
      await load();
      window.location.hash = `#settings/setup/${draft.slug}`; // R86: straight to the Setup checklist
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function runTest(key, path) {
    setTests((current) => ({ ...current, [key]: { pending: true } }));
    setError('');
    try {
      const data = await api(path, { method: 'POST', body: {} });
      setTests((current) => ({ ...current, [key]: data }));
    } catch (err) {
      setTests((current) => ({ ...current, [key]: { ok: false, error: err.message } }));
    }
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const curlKey = settings?.bot_api_key_source === 'settings' ? settings.bot_api_key : '$BOT_API_KEY';

  if (route[1] === 'setup' && route[2]) return <StoreSetupPage slug={route[2]} />;

  return (
    <div>
      <header className="page-head">
        <div>
          <p className="kicker">04 — Keys</p>
          <h1>Settings</h1>
          <p className="deck">Paste the bot key, Gemini or Vertex, and each shop’s Shopify token. Nothing on this page is written into the repo.</p>
        </div>
      </header>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      <section className="panel">
        <h2>Plugin tokens</h2>
        <p className="muted">Get the BRANDR import panel from <a href="/extension-brandr.zip">extension-brandr.zip</a>. Unzip it, open chrome://extensions, turn on Developer mode, and choose Load unpacked. Mint a token here, then click the BRANDR icon in Chrome and paste it under Plugin token.</p>
        <form className="sheet-row" onSubmit={async (event) => {
          event.preventDefault();
          const minted = await api('/api/plugin-tokens', { method: 'POST', body: { name: tokenName || 'Teammate' } });
          setFreshToken(minted.token);
          setTokenName('');
          const data = await api('/api/plugin-tokens');
          setTokens(data.tokens || []);
        }}>
          <input aria-label="Token name" value={tokenName} placeholder="Name" onChange={(event) => setTokenName(event.target.value)} />
          <button className="btn" type="submit">Mint</button>
        </form>
        {freshToken ? <p className="good">Copy this token now. It is stored hashed and will not be shown again. {freshToken}</p> : null}
        <ul className="store-list">
          {tokens.map((token) => (
            <li key={token.id}>
              <span>{token.name}</span>
              <span className="muted">{token.revoked_at ? 'Revoked' : 'Active'}</span>
              {token.revoked_at ? null : (
                <button className="btn ghost" type="button" onClick={() => api(`/api/plugin-tokens/${token.id}`, { method: 'DELETE' }).then(() => api('/api/plugin-tokens')).then((data) => setTokens(data.tokens || [])).catch((err) => setError(err.message))}>Revoke</button>
              )}
            </li>
          ))}
        </ul>
      </section>
      {!settings ? <p className="muted">Loading settings…</p> : (
        <>
          <section className="panel">
            <h2>Reporting time zone</h2>
            <p className="muted">One clock for every store and every report. Keep it the same as your Google Ads accounts.</p>
            <Field label="Time zone">
              <select value={settings.reporting_tz} disabled={busy === 'reporting-tz'} onChange={(event) => saveReportingTz(event.target.value)}>
                {zonesWith(settings.reporting_tz, settings.reporting_tz_default).map((zone) => <option key={zone} value={zone}>{zone.replace(/_/g, ' ')}</option>)}
              </select>
            </Field>
          </section>
          <section className="panel">
            <header className="row">
              <h2>Claude writes copy</h2>
              <span className={settings.claude_copy_queue ? 'good' : 'muted'}>{settings.claude_copy_queue ? `On · ${settings.claude_copy_waiting} waiting` : 'Off'}</span>
            </header>
            <p className="muted">Uses your Claude plan. New imports wait for copy. Ask Claude: “write copy for waiting imports.” After the wait, Vertex writes it.</p>
            <label className="check">
              <input
                type="checkbox"
                checked={Boolean(settings.claude_copy_queue)}
                disabled={busy === 'copy-queue'}
                onChange={(event) => saveCopyQueue({ claude_copy_queue: event.target.checked }, event.target.checked ? 'New imports now wait for Claude.' : 'Copy is back on Vertex.')}
              />
              Wait for Claude
            </label>
            <div className="key-row">
              <Field label="Wait (hours)" hint="0 = wait forever.">
                <input type="number" min="0" step="1" value={waitHours} onChange={(event) => setWaitHours(event.target.value)} />
              </Field>
              <button className="btn ghost" type="button" disabled={busy === 'copy-queue'} onClick={() => saveCopyQueue({ claude_copy_wait_hours: Number(waitHours) }, 'Wait saved.')}>Save</button>
              {settings.claude_copy_waiting ? (
                <button className="btn ghost" type="button" disabled={busy === 'copy-queue'} onClick={releaseWaiting}>Send {settings.claude_copy_waiting} to Vertex</button>
              ) : null}
            </div>
          </section>
          <section className="panel">
            <header className="row">
              <h2>Claude API copy</h2>
              <span className={settings.claude_active ? 'good' : 'muted'}>{settings.claude_active ? 'On' : settings.claude_copy_enabled ? 'On · no key' : 'Off'}</span>
            </header>
            <p className="muted">Billed to an Anthropic API key. Writes copy right away with {settings.claude_model}, then Vertex if it fails. Photos stay on Kie.</p>
            <label className="check">
              <input
                type="checkbox"
                checked={Boolean(settings.claude_copy_enabled)}
                disabled={busy === 'claude'}
                onChange={(event) => toggleClaude(event.target.checked)}
              />
              Use Claude for copy
            </label>
            {!settings.claude_api_key_set ? <p className="warn">Add an Anthropic key under Model keys.</p> : null}
          </section>
          <section className="panel">
            <h2>Connections</h2>
            <p className="muted">Green means the credential is saved or set in the environment. Test asks the service itself. Shopify uses Admin API shop.json.</p>
            <div className="connect-grid">
              {stores.map((store) => (
                <div key={store.slug} className="connect-card">
                  <div className="row">
                    <strong>{store.name}</strong>
                    <span className={store.shopify_connected ? 'good' : 'warn'}>{store.shopify_connected ? 'Connected' : 'Not connected'}</span>
                  </div>
                  <p className="muted">{store.shopify_domain || 'No domain yet'}</p>
                  <button className="btn ghost" type="button" onClick={() => runTest(store.slug, `/api/stores/${store.slug}/test`)}>Test connection</button>
                  {tests[store.slug] && !tests[store.slug].pending ? (
                    <p className={tests[store.slug].ok ? 'good' : 'warn'}>{tests[store.slug].ok ? (tests[store.slug].shop_name || 'Shopify answered.') : tests[store.slug].error}</p>
                  ) : null}
                </div>
              ))}
              <div className="connect-card">
                <div className="row">
                  <strong>Gemini</strong>
                  <span className={settings.gemini_connected ? 'good' : 'warn'}>{settings.gemini_connected ? 'Connected' : 'Not connected'}</span>
                </div>
                <p className="muted">{settings.gemini_api_key_source === 'none' ? 'No API key' : `Key from ${settings.gemini_api_key_source}`}</p>
                <button className="btn ghost" type="button" onClick={() => runTest('gemini', '/api/settings/test-gemini')}>Test connection</button>
                {tests.gemini && !tests.gemini.pending ? (
                  <p className={tests.gemini.ok ? 'good' : 'warn'}>{tests.gemini.ok ? tests.gemini.detail : tests.gemini.error}</p>
                ) : null}
              </div>
              <div className="connect-card">
                <div className="row">
                  <strong>Vertex</strong>
                  <span className={settings.vertex_connected ? 'good' : 'warn'}>{settings.vertex_connected ? 'Connected' : 'Not connected'}</span>
                </div>
                <p className="muted">
                  {settings.vertex_mode === 'service_account'
                    ? `Service account ${settings.vertex_service_account_email}`
                    : settings.vertex_mode === 'api_key'
                      ? 'API key'
                      : 'No credential'}
                  {settings.vertex_project ? ` · ${settings.vertex_project}` : ''}
                  {settings.vertex_service_account_error ? ` · ${settings.vertex_service_account_error}` : ''}
                </p>
                <button className="btn ghost" type="button" onClick={() => runTest('vertex', '/api/settings/test-vertex')}>Test connection</button>
                {tests.vertex && !tests.vertex.pending ? (
                  <p className={tests.vertex.ok ? 'good' : 'warn'}>{tests.vertex.ok ? tests.vertex.detail : tests.vertex.error}</p>
                ) : null}
              </div>
              <div className="connect-card">
                <div className="row">
                  <strong>Claude</strong>
                  <span className={settings.claude_api_key_set ? 'good' : 'warn'}>{settings.claude_api_key_set ? 'Connected' : 'Not connected'}</span>
                </div>
                <p className="muted">{settings.claude_api_key_source === 'none' ? 'No API key' : `Key from ${settings.claude_api_key_source}`} · {settings.claude_model}</p>
                <button className="btn ghost" type="button" onClick={() => runTest('claude', '/api/settings/test-claude')}>Test connection</button>
                {tests.claude && !tests.claude.pending ? (
                  <p className={tests.claude.ok ? 'good' : 'warn'}>{tests.claude.ok ? tests.claude.detail : tests.claude.error}</p>
                ) : null}
              </div>
            </div>
          </section>
          <section className="panel">
            <h2>Bot API key</h2>
            <p className="muted">Bots send <span className="mono">Authorization: Bearer …</span> on <span className="mono">/bot/v1</span>. The desk UI does not use this key.</p>
            {settings.bot_api_key_source === 'env' ? (
              <p>BOT_API_KEY is set in the environment. That value wins over anything saved here.</p>
            ) : (
              <div className="key-row">
                <input readOnly value={settings.bot_api_key} aria-label="Bot API key" />
                <button className="btn ghost" type="button" onClick={copyKey}>Copy</button>
                <button className="btn" type="button" disabled={busy === 'rotate'} onClick={rotate}>Rotate</button>
              </div>
            )}
            <pre className="log">{`curl -s ${origin}/bot/v1/stores \\
  -H "Authorization: Bearer ${curlKey}"`}</pre>
            <p className="muted"><a href="/docs">Full bot API</a> · <a href="/openapi.json">OpenAPI</a></p>
          </section>

          <section className="panel">
            <h2>Live FX rates</h2>
            <p className="muted">30-day average USD→GBP and USD→EUR from the ECB via Frankfurter. Used for all import landed cost and profit calculations. Refreshed daily.</p>
            {fxStatus ? (
              <div className="sheet-grid">
                <label>USD→GBP avg<input readOnly value={fxStatus.usd_to_gbp_avg ? `${fxStatus.usd_to_gbp_avg.toFixed(4)} (1 GBP = $${fxStatus.gbp_usd_per})` : 'fallback'} /></label>
                <label>USD→EUR avg<input readOnly value={fxStatus.usd_to_eur_avg ? `${fxStatus.usd_to_eur_avg.toFixed(4)} (1 EUR = $${fxStatus.eur_usd_per})` : 'fallback'} /></label>
                <label>Days<input readOnly value={fxStatus.days ? `${fxStatus.days} days to ${fxStatus.window_to}` : '—'} /></label>
                <label>Updated<input readOnly value={fxStatus.fetched_at ? new Date(fxStatus.fetched_at).toLocaleString() : '—'} /></label>
              </div>
            ) : <p className="muted">Loading…</p>}
            <button className="btn ghost" type="button" disabled={busy === 'fx-refresh'} onClick={refreshFxRate}>Refresh rate</button>
          </section>

          <form className="panel" onSubmit={saveKeys}>
            <h2>Model keys</h2>
            <p className="muted">Text uses {settings.claude_active ? 'Claude, then ' : ''}Vertex, then Gemini if that key is set, then a market template. Images are Nano Banana on Kie ({settings.kie_model}). {settings.kie_configured ? 'KIE_API_KEY is set in the environment.' : 'Set KIE_API_KEY on the host. No image is generated until it is set.'}</p>
            <Field label="Gemini model" hint="Text and vision QA only.">
              <input value={model} onChange={(event) => setModel(event.target.value)} />
            </Field>
            <Field label="Kie image model" hint="Default nano-banana-2-1. The only image path.">
              <input value={imageModel} onChange={(event) => setImageModel(event.target.value)} />
            </Field>
            <Field
              label="Gemini API key"
              hint={settings.gemini_api_key_source === 'env'
                ? 'A Gemini key is set in the environment.'
                : settings.gemini_api_key_set
                  ? `Saved ${settings.gemini_api_key_hint}. Leave blank to keep it.`
                  : 'Google AI Studio key. Leave blank to use templates.'}
            >
              <input
                type="password"
                autoComplete="off"
                value={secrets.gemini}
                disabled={settings.gemini_api_key_source === 'env'}
                onChange={(event) => setSecrets((current) => ({ ...current, gemini: event.target.value }))}
              />
            </Field>
            {settings.gemini_api_key_source === 'settings' && settings.gemini_api_key_set ? (
              <label className="check">
                <input type="checkbox" checked={clear.gemini} onChange={(event) => setClear((current) => ({ ...current, gemini: event.target.checked }))} />
                Remove saved Gemini key
              </label>
            ) : null}
            <div className="form-grid">
              <Field label="Vertex project" hint="Required together with the Vertex key.">
                <input value={project} onChange={(event) => setProject(event.target.value)} disabled={settings.vertex_project_source === 'env'} />
              </Field>
              <Field label="Vertex location">
                <input value={location} onChange={(event) => setLocation(event.target.value)} disabled={settings.vertex_location_source === 'env'} />
              </Field>
            </div>
            <Field
              label="Vertex service account JSON"
              hint={settings.vertex_service_account_source === 'env'
                ? 'GOOGLE_APPLICATION_CREDENTIALS_JSON is set in the environment.'
                : settings.vertex_service_account_set
                  ? `Saved for ${settings.vertex_service_account_email}. Leave blank to keep it. Encrypted at rest.`
                  : 'Paste the JSON key. Used when Gemini is unset. Project can come from the JSON or VERTEX_PROJECT_ID.'}
            >
              <textarea
                rows={5}
                autoComplete="off"
                value={secrets.serviceAccount}
                disabled={settings.vertex_service_account_source === 'env'}
                placeholder='{"type":"service_account",...}'
                onChange={(event) => setSecrets((current) => ({ ...current, serviceAccount: event.target.value }))}
              />
            </Field>
            {settings.vertex_service_account_source === 'settings' && settings.vertex_service_account_set ? (
              <label className="check">
                <input type="checkbox" checked={clear.serviceAccount} onChange={(event) => setClear((current) => ({ ...current, serviceAccount: event.target.checked }))} />
                Remove saved service account
              </label>
            ) : null}
            <Field
              label="Vertex API key"
              hint={settings.vertex_api_key_source === 'env'
                ? 'VERTEX_API_KEY is set in the environment.'
                : settings.vertex_api_key_set
                  ? `Saved ${settings.vertex_api_key_hint}. Leave blank to keep it.`
                  : 'Used only when Gemini is unset and a project is set.'}
            >
              <input
                type="password"
                autoComplete="off"
                value={secrets.vertex}
                disabled={settings.vertex_api_key_source === 'env'}
                onChange={(event) => setSecrets((current) => ({ ...current, vertex: event.target.value }))}
              />
            </Field>
            <div className="form-grid">
              <Field
                label="Anthropic API key"
                hint={settings.claude_api_key_source === 'env'
                  ? 'ANTHROPIC_API_KEY is set in the environment.'
                  : settings.claude_api_key_set
                    ? `Saved ${settings.claude_api_key_hint}. Leave blank to keep it.`
                    : 'Used only when Claude copy is on.'}
              >
                <input
                  type="password"
                  autoComplete="off"
                  value={secrets.anthropic}
                  disabled={settings.claude_api_key_source === 'env'}
                  onChange={(event) => setSecrets((current) => ({ ...current, anthropic: event.target.value }))}
                />
              </Field>
              <Field label="Claude model">
                <input value={claudeModel} disabled={settings.claude_model_source === 'env'} onChange={(event) => setClaudeModel(event.target.value)} />
              </Field>
            </div>
            {settings.claude_api_key_source === 'settings' && settings.claude_api_key_set ? (
              <label className="check">
                <input type="checkbox" checked={clear.anthropic} onChange={(event) => setClear((current) => ({ ...current, anthropic: event.target.checked }))} />
                Remove saved Anthropic key
              </label>
            ) : null}
            <Field
              label="OpenAI key (stored, not called)"
              hint={settings.openai_api_key_set ? 'A key is already stored.' : 'Optional. Copy generation will not send it anywhere.'}
            >
              <input
                type="password"
                autoComplete="off"
                value={secrets.openai}
                disabled={settings.openai_api_key_source === 'env'}
                onChange={(event) => setSecrets((current) => ({ ...current, openai: event.target.value }))}
              />
            </Field>
            {settings.openai_api_key_source === 'settings' && settings.openai_api_key_set ? (
              <label className="check">
                <input type="checkbox" checked={clear.openai} onChange={(event) => setClear((current) => ({ ...current, openai: event.target.checked }))} />
                Remove saved OpenAI key
              </label>
            ) : null}
            <Field label="Public base URL" hint={settings.suggested_base_url ? `This browser is on ${settings.suggested_base_url}.` : ''}>
              <input value={baseUrl} placeholder="https://import.example.com" onChange={(event) => setBaseUrl(event.target.value)} />
            </Field>
            <button className="btn" type="submit" disabled={busy === 'keys'}>Save keys</button>
          </form>

          {stores.map((store) => {
            const draft = drafts[store.slug];
            if (!draft) return null;
            return (
              <form
                key={store.slug}
                className="panel"
                onSubmit={(event) => {
                  event.preventDefault();
                  saveStore(store.slug);
                }}
              >
                <header className="row">
                  <h2>{store.name}</h2>
                  <span className="mono">{store.slug}</span>
                </header>
                <div className="form-grid">
                  <Field label="Shop name">
                    <input value={draft.name} onChange={(event) => patchDraft(store.slug, { name: event.target.value })} />
                  </Field>
                  <Field label="Niche">
                    <input value={draft.niche} onChange={(event) => patchDraft(store.slug, { niche: event.target.value })} />
                  </Field>
                  <Field label="Market">
                    <select value={draft.market} onChange={(event) => patchDraft(store.slug, { market: event.target.value })}>
                      {Object.keys(defaults).map((code) => <option key={code}>{code}</option>)}
                    </select>
                  </Field>
                  <Field label="Language">
                    <select value={draft.language} onChange={(event) => patchDraft(store.slug, { language: event.target.value })}>
                      <option value="en">en</option>
                      <option value="en-GB">en-GB</option>
                      <option value="de">de</option>
                    </select>
                  </Field>
                  <Field label="Currency">
                    <select value={draft.currency} onChange={(event) => patchDraft(store.slug, { currency: event.target.value })}>
                      {['USD', 'CAD', 'GBP', 'EUR'].map((code) => <option key={code}>{code}</option>)}
                    </select>
                  </Field>
                  <Field label="Symbol">
                    <input value={draft.currency_symbol} onChange={(event) => patchDraft(store.slug, { currency_symbol: event.target.value })} />
                  </Field>
                  <div className="span-2">
                    <StoreSheet
                      store={store}
                      draft={draft}
                      patch={(partial) => patchDraft(store.slug, partial)}
                      onSaved={async () => {
                        await api(`/api/stores/${store.slug}`, { method: 'PUT', body: storeSaveBody(drafts[store.slug]) });
                        await load();
                      }}
                      onError={setError}
                      busy={busy === store.slug}
                    />
                  </div>
                </div>
                <div className="actions">
                  <button
                    className="btn ghost"
                    type="button"
                    onClick={() => {
                      const market = defaults[draft.market];
                      if (!market) return;
                      patchDraft(store.slug, {
                        language: market.language,
                        currency: market.currency,
                        currency_symbol: market.currency_symbol,
                        shipping_local: market.shipping_local,
                        duty_pct: market.duty_pct,
                        vat_pct: market.vat_pct,
                        cny_per_currency: market.cny_per_currency,
                      });
                    }}
                  >
                    Use {draft.market} defaults
                  </button>
                  <button className="btn" type="submit" disabled={busy === store.slug}>Save {store.name}</button>
                  <button className="btn ghost" type="button" disabled={!!busy} onClick={() => runRequote(store.slug)}>Re-price Review now</button>
                  <button className="btn ghost" type="button" disabled={!!busy} onClick={() => runCostRefresh(store.slug, true)}>Refresh Shopify cost per item</button>
                </div>
                {requoteResults[store.slug] && (
                  <p className="muted" style={{ fontSize: '12px', margin: '6px 0 0' }}>{requoteNotice(requoteResults[store.slug])}</p>
                )}
                {costRefresh[store.slug] && (() => {
                  const cr = costRefresh[store.slug];
                  return (
                    <div style={{ fontSize: '12px', margin: '6px 0 0' }}>
                      <p className="muted">{cr.message}</p>
                      {cr.dry_run && cr.examples?.length > 0 && (
                        <>
                          <p className="muted">Examples (old → new cost):</p>
                          <ul className="muted" style={{ margin: '2px 0', paddingLeft: '16px' }}>
                            {cr.examples.map((ex, i) => (
                              <li key={i}>{ex.sku}: {ex.old_cost ?? '—'} → {ex.new_cost}</li>
                            ))}
                          </ul>
                          <button className="btn" type="button" disabled={!!busy} onClick={() => runCostRefresh(store.slug, false)}>Confirm — apply to Shopify</button>
                        </>
                      )}
                    </div>
                  );
                })()}
              </form>
            );
          })}

          <form className="panel" onSubmit={addShop}>
            <h2>Add a shop</h2>
            <p className="muted">A new shop gets the market’s language, currency, and cost defaults, plus a starter brand voice.</p>
            <div className="form-grid">
              <Field label="Slug">
                <input value={newShop.slug} placeholder="adler-nord" onChange={(event) => { setSlugTouched(true); setNewShop((current) => ({ ...current, slug: event.target.value })); }} />
              </Field>
              <Field label="Name">
                <input value={newShop.name} placeholder="Adler Nord" onChange={(event) => setNewShop((current) => ({ ...current, name: event.target.value, slug: slugTouched ? current.slug : slugify(event.target.value) }))} />
              </Field>
              <Field label="Market">
                <select value={newShop.market} onChange={(event) => setNewShop((current) => ({ ...current, market: event.target.value }))}>
                  {['US', 'CA', 'UK', 'DE'].map((code) => <option key={code}>{code}</option>)}
                </select>
              </Field>
              <Field label="Shopify domain (optional)">
                <input value={newShop.shop_domain} placeholder="store.myshopify.com" onChange={(event) => setNewShop((current) => ({ ...current, shop_domain: event.target.value }))} />
              </Field>
              <Field label="Shopify client ID (optional)">
                <input value={newShop.client_id} onChange={(event) => setNewShop((current) => ({ ...current, client_id: event.target.value }))} />
              </Field>
              <Field label="Shopify client secret (optional)">
                <input type="password" autoComplete="off" value={newShop.client_secret} onChange={(event) => setNewShop((current) => ({ ...current, client_secret: event.target.value }))} />
              </Field>
            </div>
            <button className="btn" type="submit" disabled={busy === 'new'}>Add shop</button>
          </form>
        </>
      )}
    </div>
  );
}
