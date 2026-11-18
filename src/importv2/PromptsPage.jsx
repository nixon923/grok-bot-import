/**
 * Import v2 — Prompts page.
 * Tag tree, editable prompt text, per-store overrides, editable background presets,
 * Brand name generator, and teach-by-chat house rules.
 */
import { useEffect, useState, useCallback } from 'react';
import { api } from '../api.js';
import { Banner } from '../ui.jsx';

const STORES_DEFAULT = [{ slug: '*', name: 'Default' }];

// Premium brand name generator — no curated lists, just phonemic patterns
const PREFIXES = ['Ael','Arc','Aur','Ax','Bel','Bren','Cal','Cas','Cel','Cor','Dal','Dav','Del','Dom','Dun','El','Era','Ev','Fox','Gal','Hal','Hav','Ion','Ivo','Jay','Kai','Lan','Leo','Lev','Lin','Lor','Luc','Lun','Lux','Mal','Mar','Max','Mil','Mon','Mor','Mur','Nav','Nor','Nov','Oak','Oc','Or','Par','Pav','Pier','Qua','Raf','Rey','Ric','Riv','Rob','Ros','Roy','Ryd','Sal','San','Sav','Sen','Ser','Sil','Sol','Sor','Stir','Sto','Sum','Tal','Tan','Ter','Tor','Val','Ven','Vic','Vil','Viv','Vol','Wes','Win','Xan','Yar','Zel'];
const SUFFIXES = ['a','aine','al','an','ane','ara','ari','aris','aro','art','as','ca','co','da','den','don','dor','dra','e','el','en','era','ero','et','eux','ford','ia','ien','ier','in','ine','io','ion','is','ium','ix','la','lan','lar','las','le','len','li','lon','lor','los','lux','ma','mer','mi','mo','mon','na','ne','ni','no','nor','on','or','ora','ore','ori','os','ot','ra','ran','re','ri','rin','rio','ron','ror','ros','ru','rum','rus','sa','sen','si','son','sor','ta','tan','te','ten','ti','tion','to','ton','tor','tus','ul','un','us','val','van','vel','ven','ver','via','vil','vin','vis','vo','vol'];

function generateBrandName() {
  const pre = PREFIXES[Math.floor(Math.random() * PREFIXES.length)];
  const suf = SUFFIXES[Math.floor(Math.random() * SUFFIXES.length)];
  const name = pre + suf;
  // Sometimes add a second word for a 2-word brand
  if (Math.random() > 0.5) {
    const pre2 = PREFIXES[Math.floor(Math.random() * PREFIXES.length)];
    const suf2 = SUFFIXES[Math.floor(Math.random() * SUFFIXES.length)];
    return name.charAt(0).toUpperCase() + name.slice(1) + ' ' + (pre2 + suf2).charAt(0).toUpperCase() + (pre2 + suf2).slice(1);
  }
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function PromptsPage() {
  const [categories, setCategories] = useState(null);
  const [path, setPath] = useState('');
  const [label, setLabel] = useState('');
  const [base, setBase] = useState('');
  const [backgrounds, setBackgrounds] = useState([]);
  const [versions, setVersions] = useState([]);
  const [stores, setStores] = useState([]);
  const [storeSlug, setStoreSlug] = useState('*');
  // Per-store override state
  const [overridePrompt, setOverridePrompt] = useState('');
  const [overrideMode, setOverrideMode] = useState('none'); // 'none'|'full'
  const [overrideLoading, setOverrideLoading] = useState(false);
  // House rules
  const [rules, setRules] = useState([]);
  const [ruleText, setRuleText] = useState('');
  const [ruleStore, setRuleStore] = useState('*');
  // Brand name generator
  const [brandName, setBrandName] = useState(() => generateBrandName());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function loadCategories(selectPath) {
    const data = await api('/api/prompt-library');
    setCategories(data.categories || []);
    const next = selectPath || path || data.categories?.[0]?.path || '';
    setPath(next);
    const cat = (data.categories || []).find((c) => c.path === next) || data.categories?.[0];
    if (cat) fillCategory(cat);
  }

  function fillCategory(cat) {
    setLabel(cat.label || '');
    setBase(cat.base_prompt || '');
    setBackgrounds((cat.backgrounds || []).map((b) => ({ ...b })));
  }

  async function loadOverride(slug, catPath) {
    if (!slug || slug === '*' || !catPath) {
      setOverridePrompt('');
      setOverrideMode('none');
      return;
    }
    setOverrideLoading(true);
    try {
      const r = await api(`/api/brands/${encodeURIComponent(slug)}/prompt-overrides`);
      const override = (r.overrides || []).find((o) => o.category_path === catPath && !o.brand_name);
      if (override?.mode === 'full') {
        setOverridePrompt(override.full_prompt || '');
        setOverrideMode('full');
      } else {
        setOverridePrompt('');
        setOverrideMode('none');
      }
    } catch {
      setOverridePrompt('');
      setOverrideMode('none');
    } finally {
      setOverrideLoading(false);
    }
  }

  async function loadRules(slug) {
    try {
      const r = await api(`/api/v2/learn-rules/${encodeURIComponent(slug || '*')}`);
      setRules(r.rules || []);
    } catch {}
  }

  async function loadVersions(catPath) {
    if (!catPath) return;
    try {
      const r = await api(`/api/v2/versions/prompt/${encodeURIComponent(catPath)}`);
      setVersions((r.versions || []).slice(0, 10));
    } catch {
      setVersions([]);
    }
  }

  useEffect(() => {
    loadCategories().catch((err) => setError(err.message));
    api('/api/stores').then((b) => setStores([{ slug: '*', name: 'Default' }, ...(b.stores || []).map((s) => ({ slug: s.slug, name: s.name }))])).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    loadRules(storeSlug);
    if (path) loadOverride(storeSlug, path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeSlug]);

  function chooseCategory(nextPath) {
    const cat = (categories || []).find((c) => c.path === nextPath);
    setPath(nextPath);
    if (cat) fillCategory(cat);
    setNotice('');
    loadVersions(nextPath);
    loadOverride(storeSlug, nextPath);
  }

  async function saveCategory(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (storeSlug && storeSlug !== '*') {
        // Save store override
        const mode = overridePrompt.trim() ? 'full' : 'none';
        await api(`/api/brands/${encodeURIComponent(storeSlug)}/prompt-overrides`, {
          method: 'PUT',
          body: { category_path: path, brand_name: '', mode, full_prompt: overridePrompt.trim() },
        });
        setOverrideMode(mode);
      } else {
        // Save shared prompt
        await api('/api/prompt-library/categories', {
          method: 'PUT',
          body: { path, label, base_prompt: base },
        });
        // Save backgrounds
        for (const bg of backgrounds) {
          if (bg.id) {
            await api(`/api/prompt-library/backgrounds/${bg.id}`, {
              method: 'PUT',
              body: { category_path: path, name: bg.name, body: bg.body },
            });
          } else if (bg.name && bg.body) {
            await api('/api/prompt-library/backgrounds', {
              method: 'POST',
              body: { category_path: path, name: bg.name, body: bg.body },
            });
          }
        }
      }
      setNotice('Saved.');
      await loadCategories(path);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteBackground(id) {
    try {
      await api(`/api/prompt-library/backgrounds/${id}`, { method: 'DELETE' });
      setBackgrounds((bgs) => bgs.filter((b) => b.id !== id));
    } catch (err) {
      setError(err.message);
    }
  }

  function addBackground() {
    setBackgrounds((bgs) => [...bgs, { id: '', name: '', body: '' }]);
  }

  async function submitRule(e) {
    e.preventDefault();
    if (!ruleText.trim()) return;
    setBusy(true);
    setError('');
    try {
      await api('/api/v2/house-rules', {
        method: 'POST',
        body: { store_slug: ruleStore, text: ruleText.trim(), scope: 'copy' },
      });
      setRuleText('');
      setNotice('Rule saved.');
      await loadRules(storeSlug);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function deleteRule(id) {
    try {
      await api(`/api/v2/learn-rules/${id}`, { method: 'DELETE' });
      setRules((rs) => rs.filter((r) => r.id !== id));
    } catch {}
  }

  async function toggleRule(id, active) {
    try {
      const r = await api(`/api/v2/learn-rules/${id}`, { method: 'PATCH', body: { active } });
      setRules((rs) => rs.map((rule) => (rule.id === id ? { ...rule, ...r.rule } : rule)));
    } catch {}
  }

  const isStoreOverride = storeSlug && storeSlug !== '*';
  const current = (categories || []).find((c) => c.path === path);

  return (
    <div className="pv2-page">
      <header className="page-head">
        <div>
          <p className="kicker">Image prompts</p>
          <h1>Prompts</h1>
        </div>
      </header>

      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>

      {categories === null ? <p className="subtle">Loading…</p> : (
        <div className="pv2-layout">
          {/* Left: tag tree */}
          <div className="pv2-tree">
            {categories.map((cat) => (
              <button
                key={cat.path}
                type="button"
                className={`pv2-tree-item ${cat.path === path ? 'active' : ''}`}
                onClick={() => chooseCategory(cat.path)}
              >
                <span className="pv2-tree-label">{cat.label}</span>
                <span className="pv2-tree-path">{cat.path}</span>
              </button>
            ))}
          </div>

          {/* Right: editor */}
          <div className="pv2-editor">
            {current ? (
              <>
                {/* Per-store override chips */}
                <div className="pv2-store-row">
                  {(stores.length ? stores : STORES_DEFAULT).map((s) => (
                    <button
                      key={s.slug}
                      type="button"
                      className={`pv2-store-chip ${storeSlug === s.slug ? 'active' : ''}`}
                      onClick={() => setStoreSlug(s.slug)}
                    >
                      {s.name}
                    </button>
                  ))}
                </div>

                <form onSubmit={saveCategory} className="pv2-form">
                  {isStoreOverride ? (
                    // Store override editor
                    <div className="pv2-field">
                      <label className="pv2-label">
                        Override prompt for {stores.find((s) => s.slug === storeSlug)?.name || storeSlug}
                        {overrideLoading ? <span className="subtle"> (loading…)</span> : null}
                      </label>
                      <p className="pv2-hint">Leave blank to use the Default prompt.</p>
                      <textarea
                        className="pv2-textarea"
                        rows={12}
                        value={overridePrompt}
                        onChange={(e) => setOverridePrompt(e.target.value)}
                        placeholder={base}
                      />
                      {overrideMode === 'full' && !overridePrompt.trim() ? (
                        <p className="pv2-hint" style={{ color: 'var(--accent)' }}>Saving blank will remove the override.</p>
                      ) : null}
                    </div>
                  ) : (
                    // Shared / Default editor
                    <>
                      {/* Background scene presets — editable */}
                      <div className="pv2-bg-section">
                        <div className="pv2-label-row">
                          <span className="pv2-label">Background scenes</span>
                          <button type="button" className="ui-btn ghost pv2-add-bg-btn" onClick={addBackground}>+ Add</button>
                        </div>
                        {backgrounds.length === 0 ? (
                          <p className="subtle" style={{ fontSize: 12 }}>No scenes yet. Add one above.</p>
                        ) : null}
                        {backgrounds.map((bg, i) => (
                          <div key={bg.id || `new-${i}`} className="pv2-bg-row">
                            <input
                              className="pv2-bg-name"
                              placeholder="Scene name"
                              value={bg.name}
                              onChange={(e) => setBackgrounds((bgs) => bgs.map((b, j) => j === i ? { ...b, name: e.target.value } : b))}
                            />
                            <textarea
                              className="pv2-bg-body"
                              rows={2}
                              placeholder="Background prompt text"
                              value={bg.body}
                              onChange={(e) => setBackgrounds((bgs) => bgs.map((b, j) => j === i ? { ...b, body: e.target.value } : b))}
                            />
                            {bg.id ? (
                              <button type="button" className="pv2-bg-del" onClick={() => deleteBackground(bg.id)} title="Delete">×</button>
                            ) : (
                              <button type="button" className="pv2-bg-del" onClick={() => setBackgrounds((bgs) => bgs.filter((_, j) => j !== i))} title="Remove">×</button>
                            )}
                          </div>
                        ))}
                      </div>

                      <div className="pv2-field">
                        <label className="pv2-label">Base prompt</label>
                        <textarea
                          className="pv2-textarea"
                          rows={12}
                          value={base}
                          onChange={(e) => setBase(e.target.value)}
                        />
                      </div>
                    </>
                  )}
                  <button type="submit" className="ui-btn solid" disabled={busy}>
                    Save {isStoreOverride ? stores.find((s) => s.slug === storeSlug)?.name || storeSlug : current.path}
                  </button>
                </form>

                {/* Version history (shared only) */}
                {!isStoreOverride && versions.length > 0 ? (
                  <div className="pv2-versions">
                    <p className="pv2-label">Version history</p>
                    {versions.map((v, i) => (
                      <div key={v.id} className="pv2-version-row">
                        <span className="pv2-version-num">v{i + 1}</span>
                        <span className="pv2-version-body">{String(v.body || '').slice(0, 80)}…</span>
                        <button
                          type="button"
                          className="ui-btn ghost pv2-restore-btn"
                          onClick={() => { setBase(v.body || ''); setNotice('Restored. Save to apply.'); }}
                        >
                          Restore
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </>
            ) : null}

            {/* Brand name generator */}
            <div className="pv2-brand-section">
              <p className="pv2-label">Brand name</p>
              <div className="pv2-brand-row">
                <span className="pv2-brand-name">{brandName}</span>
                <button
                  type="button"
                  className="ui-btn ghost"
                  onClick={() => setBrandName(generateBrandName())}
                >
                  Shuffle
                </button>
              </div>
              <p className="subtle" style={{ fontSize: 11, marginTop: 4 }}>Random premium-sounding name. Shuffle for a new one.</p>
            </div>

            {/* House rules */}
            <div className="pv2-rules">
              <p className="pv2-label">House rules</p>
              <form className="pv2-rule-form" onSubmit={submitRule}>
                <select
                  className="pv2-rule-store"
                  value={ruleStore}
                  onChange={(e) => setRuleStore(e.target.value)}
                >
                  {(stores.length ? stores : STORES_DEFAULT).map((s) => (
                    <option key={s.slug} value={s.slug}>{s.name}</option>
                  ))}
                </select>
                <input
                  type="text"
                  className="pv2-rule-input"
                  placeholder="Always mention free returns…"
                  value={ruleText}
                  onChange={(e) => setRuleText(e.target.value)}
                />
                <button type="submit" className="ui-btn solid" disabled={busy || !ruleText.trim()}>Add</button>
              </form>

              {/* Store filter chips */}
              <div className="pv2-store-row" style={{ marginTop: 8 }}>
                {(stores.length ? stores : STORES_DEFAULT).map((s) => (
                  <button
                    key={s.slug}
                    type="button"
                    className={`pv2-store-chip ${storeSlug === s.slug ? 'active' : ''}`}
                    onClick={() => setStoreSlug(s.slug)}
                  >
                    {s.name}
                  </button>
                ))}
              </div>

              <div className="pv2-rules-list">
                {rules.length === 0 ? <p className="subtle" style={{ fontSize: 12 }}>No rules yet.</p> : null}
                {rules.map((r) => (
                  <div key={r.id} className="pv2-rule-row">
                    <label className="pv2-rule-toggle">
                      <input
                        type="checkbox"
                        checked={!!r.active}
                        onChange={(e) => toggleRule(r.id, e.target.checked ? 1 : 0)}
                      />
                    </label>
                    <span className="pv2-rule-text">{r.text}</span>
                    <span className="pv2-rule-meta">{r.store_slug === '*' ? 'all' : r.store_slug}</span>
                    <button type="button" className="pv2-rule-del" onClick={() => deleteRule(r.id)} title="Delete">×</button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
