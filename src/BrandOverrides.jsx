import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner, Field } from './ui.jsx';

const EMPTY = { mode: 'none', full_prompt: '', backgrounds: [], brand_name: '' };

export function BrandOverrides({ slug, names }) {
  const [categories, setCategories] = useState([]);
  const [overrides, setOverrides] = useState([]);
  const [path, setPath] = useState('');
  const [brandName, setBrandName] = useState('');
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!slug) return;
    let cancel = false;
    Promise.all([api('/api/prompt-library'), api(`/api/brands/${slug}/prompt-overrides`)])
      .then(([library, saved]) => {
        if (cancel) return;
        setCategories(library.categories || []);
        setOverrides(saved.overrides || []);
        setPath((current) => current || library.categories?.[0]?.path || '');
      })
      .catch((err) => {
        if (!cancel) setError(err.message);
      });
    return () => {
      cancel = true;
    };
  }, [slug]);

  useEffect(() => {
    const match = overrides.find((row) => row.category_path === path && row.brand_name === brandName);
    if (!match) {
      setForm({ ...EMPTY, brand_name: brandName });
      return;
    }
    setForm({
      mode: match.mode,
      full_prompt: match.full_prompt || '',
      backgrounds: (match.backgrounds || []).map((item) => ({ ...item })),
      brand_name: brandName,
    });
  }, [path, brandName, overrides]);

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await api(`/api/brands/${slug}/prompt-overrides`, {
        method: 'PUT',
        body: {
          category_path: path,
          brand_name: brandName,
          mode: form.mode,
          full_prompt: form.full_prompt,
          backgrounds: form.backgrounds,
        },
      });
      setOverrides(data.overrides || []);
      setNotice(form.mode === 'none' ? 'Override cleared. The shared prompt is used.' : 'Override saved. It wins over the shared prompt.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>Image prompt overrides</h2>
      <p className="muted">Per shop, and optionally one brand name. Backgrounds replace only the [BACKGROUND] slot. Full replaces the entire prompt for that category. Resolution is brand override, then the shared prompt.</p>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      <form onSubmit={save}>
        <div className="form-grid">
          <Field label="Category">
            <select value={path} onChange={(event) => setPath(event.target.value)}>
              {categories.map((category) => (
                <option key={category.path} value={category.path}>{category.path}</option>
              ))}
            </select>
          </Field>
          <Field label="Brand name" hint="Blank applies to every name in this shop.">
            <select value={brandName} onChange={(event) => setBrandName(event.target.value)}>
              <option value="">All names</option>
              {(names || []).map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </Field>
        </div>
        <Field label="Override">
          <select value={form.mode} onChange={(event) => setForm((current) => ({ ...current, mode: event.target.value }))}>
            <option value="none">Use the shared prompt</option>
            <option value="backgrounds">Replace backgrounds</option>
            <option value="full">Replace the entire prompt</option>
          </select>
        </Field>
        {form.mode === 'full' ? (
          <Field label="Full prompt" hint="[SIZE] is still replaced with the ratio.">
            <textarea rows={10} value={form.full_prompt} onChange={(event) => setForm((current) => ({ ...current, full_prompt: event.target.value }))} />
          </Field>
        ) : null}
        {form.mode === 'backgrounds' ? (
          <div>
            {form.backgrounds.map((background, index) => (
              <div key={index} className="context-card">
                <Field label="Name">
                  <input
                    value={background.name}
                    onChange={(event) => {
                      const backgrounds = form.backgrounds.slice();
                      backgrounds[index] = { ...background, name: event.target.value };
                      setForm((current) => ({ ...current, backgrounds }));
                    }}
                  />
                </Field>
                <Field label="Scene">
                  <textarea
                    rows={4}
                    value={background.body}
                    onChange={(event) => {
                      const backgrounds = form.backgrounds.slice();
                      backgrounds[index] = { ...background, body: event.target.value };
                      setForm((current) => ({ ...current, backgrounds }));
                    }}
                  />
                </Field>
              </div>
            ))}
            <button
              className="btn ghost"
              type="button"
              onClick={() => setForm((current) => ({
                ...current,
                backgrounds: [...current.backgrounds, { name: 'Custom', body: 'Background: ' }],
              }))}
            >
              Add background
            </button>
          </div>
        ) : null}
        <div className="actions">
          <button className="btn" type="submit" disabled={busy || !path}>Save override</button>
        </div>
      </form>
    </section>
  );
}
