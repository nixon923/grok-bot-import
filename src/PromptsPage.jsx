import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner, Field } from './ui.jsx';

export function PromptsPage() {
  // One card per category. The text is the Nano Banana image prompt.
  const [categories, setCategories] = useState(null);
  const [path, setPath] = useState('');
  const [label, setLabel] = useState('');
  const [base, setBase] = useState('');
  const [backgrounds, setBackgrounds] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newPath, setNewPath] = useState('');
  const [newLabel, setNewLabel] = useState('');

  async function load(selectPath) {
    const data = await api('/api/prompt-library');
    setCategories(data.categories);
    const next = selectPath || path || data.categories[0]?.path || '';
    setPath(next);
    const category = data.categories.find((item) => item.path === next) || data.categories[0];
    if (category) fill(category);
  }

  function fill(category) {
    setLabel(category.label);
    setBase(category.base_prompt);
    setBackgrounds(category.backgrounds.map((item) => ({ ...item })));
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
    // initial load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function choose(nextPath) {
    const category = (categories || []).find((item) => item.path === nextPath);
    setPath(nextPath);
    if (category) fill(category);
    setNotice('');
  }

  async function saveCategory(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api('/api/prompt-library/categories', {
        method: 'PUT',
        body: { path, label, base_prompt: base },
      });
      for (const background of backgrounds) {
        if (background.id) {
          await api(`/api/prompt-library/backgrounds/${background.id}`, {
            method: 'PUT',
            body: { category_path: path, name: background.name, body: background.body },
          });
        }
      }
      setNotice('Prompt saved. Brand overrides still win when one is set.');
      await load(path);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function addBackground() {
    setBusy(true);
    setError('');
    try {
      await api('/api/prompt-library/backgrounds', {
        method: 'POST',
        body: { category_path: path, name: 'New background', body: 'Background: describe the scene. No text, no people, no logos.' },
      });
      await load(path);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function removeBackground(id) {
    setBusy(true);
    setError('');
    try {
      await api(`/api/prompt-library/backgrounds/${id}`, { method: 'DELETE' });
      await load(path);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function addCategory(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('/api/prompt-library/categories', {
        method: 'PUT',
        body: {
          path: newPath,
          label: newLabel || newPath,
          base_prompt: `Create a [SIZE] product photograph for ${newPath || 'this category'}.\n\n[BACKGROUND]\n\nNo text, no watermarks, no added logos.`,
        },
      });
      const saved = newPath.toUpperCase();
      setAdding(false);
      setNewPath('');
      setNewLabel('');
      setNotice('Category added. It shows up on Picks once a product uses that path.');
      await load(saved.includes('>') ? saved.split('>').map((part) => part.trim()).join('>') : saved);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const current = (categories || []).find((item) => item.path === path);

  return (
    <div>
      <header className="page-head">
        <div>
          <p className="kicker">Image library</p>
          <h1>Prompts</h1>
          <p className="deck">Shared category structure, with a [BACKGROUND] slot where the category has one. [SIZE] is filled from the ratio on the pick. A brand override on the Brand tab replaces the backgrounds or the whole prompt.</p>
        </div>
        <button className="btn" type="button" onClick={() => setAdding((open) => !open)}>Add category</button>
      </header>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      {adding ? (
        <form className="panel" onSubmit={addCategory}>
          <div className="form-grid">
            <Field label="Path" hint="HOME>ALL or JEWELRY>ALL">
              <input value={newPath} onChange={(event) => setNewPath(event.target.value)} placeholder="HOME>ALL" required />
            </Field>
            <Field label="Label">
              <input value={newLabel} onChange={(event) => setNewLabel(event.target.value)} placeholder="Home" />
            </Field>
          </div>
          <button className="btn" type="submit" disabled={busy}>Create</button>
        </form>
      ) : null}
      {categories === null ? <p className="muted">Loading prompts…</p> : (
        <div className="editor-layout">
          <div className="prompt-list">
            {categories.map((category) => (
              <button
                key={category.path}
                type="button"
                className={`prompt-row ${category.path === path ? 'on' : ''}`}
                onClick={() => choose(category.path)}
              >
                <strong>{category.label}</strong>
                <span>{category.path}{category.placeholder ? ' · placeholder' : ''} · {category.backgrounds.length} backgrounds</span>
              </button>
            ))}
          </div>
          {current ? (
            <form className="panel" onSubmit={saveCategory}>
              {current.placeholder ? <p className="banner bad">Placeholder. Replace this text before you rely on it. Bags and shoes were left for you to fill.</p> : null}
              <Field label="Label">
                <input value={label} onChange={(event) => setLabel(event.target.value)} />
              </Field>
              <Field label="Base structure" hint="Keep [SIZE]. Keep [BACKGROUND] on its own line when backgrounds should swap in.">
                <textarea rows={16} value={base} onChange={(event) => setBase(event.target.value)} />
              </Field>
              <div className="row">
                <h2>Backgrounds</h2>
                <button className="btn ghost" type="button" disabled={busy} onClick={addBackground}>Add background</button>
              </div>
              {backgrounds.length === 0 ? <p className="muted">No swappable background. The scene is written in the base prompt.</p> : null}
              {backgrounds.map((background, index) => (
                <div key={background.id} className="context-card">
                  <Field label="Name">
                    <input
                      value={background.name}
                      onChange={(event) => {
                        const next = backgrounds.slice();
                        next[index] = { ...background, name: event.target.value };
                        setBackgrounds(next);
                      }}
                    />
                  </Field>
                  <Field label="Scene">
                    <textarea
                      rows={6}
                      value={background.body}
                      onChange={(event) => {
                        const next = backgrounds.slice();
                        next[index] = { ...background, body: event.target.value };
                        setBackgrounds(next);
                      }}
                    />
                  </Field>
                  <button className="text-link" type="button" disabled={busy} onClick={() => removeBackground(background.id)}>Remove background</button>
                </div>
              ))}
              <button className="btn" type="submit" disabled={busy}>Save {current.path}</button>
            </form>
          ) : null}
        </div>
      )}
    </div>
  );
}
