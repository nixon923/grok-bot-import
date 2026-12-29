import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

const BRAND_KEY = 'kit.brand';
const listeners = new Set();
let configCache = null;
let configPromise = null;

export function loadConfig(force = false) {
  if (configCache && !force) return Promise.resolve(configCache);
  if (!configPromise || force) {
    configPromise = api('/api/kit/config').then((c) => { configCache = c; return c; }).finally(() => { configPromise = null; });
  }
  return configPromise;
}

export function useKitConfig() {
  const [config, setConfig] = useState(configCache);
  useEffect(() => {
    let live = true;
    loadConfig().then((c) => live && setConfig(c)).catch(() => {});
    return () => { live = false; };
  }, []);
  return config;
}

function storedBrand() {
  try { return localStorage.getItem(BRAND_KEY) || ''; } catch { return ''; }
}

export function selectBrand(id) {
  try { localStorage.setItem(BRAND_KEY, id || ''); } catch { /* private mode */ }
  for (const fn of listeners) fn(id || '');
}

/**
 * The brand being worked on, shared by Approval, Studio and Snippets.
 * Polls while Claude is writing.
 */
export function useBrand() {
  const [brands, setBrands] = useState(null);
  const [id, setId] = useState(storedBrand);
  const [state, setState] = useState(null);
  const [error, setError] = useState('');
  const seq = useRef(0);

  useEffect(() => {
    const fn = (next) => setId(next);
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, []);

  const loadBrands = useCallback(async () => {
    const out = await api('/api/kit/brands');
    setBrands(out.brands);
    return out.brands;
  }, []);

  useEffect(() => {
    loadBrands().then((list) => {
      if (!list.length) return;
      if (!list.some((b) => b.id === storedBrand())) selectBrand(list[0].id);
    }).catch((e) => setError(e.message));
  }, [loadBrands]);

  const load = useCallback(async (brandId = id) => {
    if (!brandId) { setState(null); return null; }
    const mine = ++seq.current;
    try {
      const next = await api(`/api/kit/brands/${brandId}`);
      if (mine === seq.current) { setState(next); setError(''); }
      return next;
    } catch (e) {
      if (e.status === 404) { selectBrand(''); loadBrands(); }
      if (mine === seq.current) setError(e.message);
      return null;
    }
  }, [id, loadBrands]);

  useEffect(() => { setState(null); load(id); }, [id, load]);

  // Poll while a page is queued or being written.
  const busy = Boolean(state?.docs?.some((d) => d.status === 'queued' || d.status === 'writing'));
  useEffect(() => {
    if (!busy) return undefined;
    const timer = setInterval(() => load(), 4000);
    return () => clearInterval(timer);
  }, [busy, load]);

  const apply = useCallback((next) => {
    if (next?.brand) {
      seq.current += 1;
      setState(next);
      setBrands((list) => (list || []).map((b) => (b.id === next.brand.id ? { ...b, name: next.brand.name, countries: next.brand.countries, domain: next.brand.facts.domain, store_slug: next.brand.store_slug } : b)));
    }
    return next;
  }, []);

  const patch = useCallback(async (body) => apply(await api(`/api/kit/brands/${id}`, { method: 'PATCH', body })), [id, apply]);

  const create = useCallback(async (body) => {
    const next = await api('/api/kit/brands', { method: 'POST', body });
    await loadBrands();
    selectBrand(next.brand.id);
    return next;
  }, [loadBrands]);

  const remove = useCallback(async () => {
    await api(`/api/kit/brands/${id}`, { method: 'DELETE' });
    const list = await loadBrands();
    selectBrand(list[0]?.id || '');
  }, [id, loadBrands]);

  return { brands, id, state, error, load, apply, patch, create, remove, busy };
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    return ok;
  }
}

export function fillTokens(code, values) {
  if (!values) return code;
  return String(code).replace(/\[\[\s*([a-z_]+)\s*\]\]/g, (m, name) => (values[name] ? values[name] : m));
}

export function timeAgo(isoText) {
  if (!isoText) return '';
  const s = Math.max(0, (Date.now() - Date.parse(isoText)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const STORE_KEY = 'kit.studio.store';

/** Studio works on a connected Shopify store. Fresh list, remembered pick. */
export function useStudioStores() {
  const [stores, setStores] = useState(null);
  const [slug, setSlug] = useState(() => { try { return localStorage.getItem(STORE_KEY) || ''; } catch { return ''; } });
  const reload = useCallback(async () => {
    try {
      const out = await api('/api/kit/stores');
      setStores(out.stores);
      return out.stores;
    } catch {
      setStores((list) => list || []);
      return [];
    }
  }, []);
  useEffect(() => { reload(); }, [reload]);
  const select = useCallback((next) => {
    setSlug(next);
    try { localStorage.setItem(STORE_KEY, next); } catch { /* private mode */ }
  }, []);
  const connected = (stores || []).filter((s) => s.connected);
  const store = connected.find((s) => s.slug === slug) || connected[0] || null;
  return { stores, connected, store, select, reload };
}

/** A kit brand's pages, read-only, polled while Claude writes (Studio sale words). */
export function useBrandDocs(brandId) {
  const [state, setState] = useState(null);
  const load = useCallback(async () => {
    if (!brandId) { setState(null); return; }
    try { setState(await api(`/api/kit/brands/${brandId}`)); } catch { setState(null); }
  }, [brandId]);
  useEffect(() => { load(); }, [load]);
  const busy = Boolean(state?.docs?.some((d) => d.status === 'queued' || d.status === 'writing'));
  useEffect(() => {
    if (!busy) return undefined;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [busy, load]);
  return { id: brandId, state, apply: setState, load };
}
