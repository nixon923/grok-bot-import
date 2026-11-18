/**
 * Import v2 — Prompts page.
 * Tag tree, editable prompt text, per-store overrides, background scene chips,
 * version history, and teach-by-chat house rules.
 */
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Banner } from '../ui.jsx';

const STORES_DEFAULT = [{ slug: '*', name: 'Default' }];

export function PromptsPage() {
  const [categories, setCategories] = useState(null);
  const [path, setPath] = useState('');
  const [label, setLabel] = useState('');
  const [base, setBase] = useState('');
  const [backgrounds, setBackgrounds] = useState([]);
  const [versions, setVersions] = useState([]);
  const [stores, setStores] = useState([]);
  const [storeSlug, setStoreSlug] = useState('*');
  const [rules, setRules] = useState([]);
  const [ruleText, setRuleText] = useState('');
  const [ruleStore, setRuleStore] = useState('*');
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

  async function loadRules(slug) {
    try {
      const r = await api(`/api/v2/learn-rules/${encodeURIComponent(slug || '*')}`);
      setRules(r.rules || []);
    } catch {}
  }

  async function loadVersions(catPath) {
    if (!catPath) return;
    try {
      // version history key is the category path as the "field"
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeSlug]);

  function chooseCategory(nextPath) {
    const cat = (categories || []).find((c) => c.path === nextPath);
    setPath(nextPath);
    if (cat) fillCategory(cat);
    setNotice('');
    loadVersions(nextPath);
  }

  async function saveCategory(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api('/api/prompt-library/categories', {
        method: 'PUT',
        body: { path, label, base_prompt: base },
      });
      for (const bg of backgrounds) {
        if (bg.id) {
          await api(`/api/prompt-library/backgrounds/${bg.id}`, {
            method: 'PUT',
            body: { category_path: path, name: bg.name, body: bg.body },
          });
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

                {/* Background scene chips */}
                {backgrounds.length > 0 ? (
                  <div className="pv2-scenes-row">
                    <span className="pv2-label">Scenes</span>
                    {backgrounds.map((bg) => (
                      <span key={bg.id} className="pv2-scene-chip">{bg.name}</span>
                    ))}
                  </div>
                ) : null}

                {/* Prompt editor */}
                <form onSubmit={saveCategory} className="pv2-form">
                  <div className="pv2-field">
                    <label className="pv2-label">Base prompt</label>
                    <textarea
                      className="pv2-textarea"
                      rows={12}
                      value={base}
                      onChange={(e) => setBase(e.target.value)}
                    />
                  </div>
                  <button type="submit" className="ui-btn solid" disabled={busy}>Save {current.path}</button>
                </form>

                {/* Version history */}
                {versions.length > 0 ? (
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
