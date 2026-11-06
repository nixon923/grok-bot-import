import { useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { Banner, Field } from './ui.jsx';

const EMPTY = { name: '', kind: 'image', store: '', tags: '', body: '', active: true };

function toForm(prompt) {
  return {
    name: prompt.name,
    kind: 'image',
    store: prompt.store || '',
    tags: (prompt.tags || []).join(', '),
    body: prompt.body,
    active: prompt.active,
  };
}

export function PromptsPage() {
  const [prompts, setPrompts] = useState(null);
  const [stores, setStores] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [tag, setTag] = useState('all');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  async function load(selectId) {
    const [promptData, storeData] = await Promise.all([api('/api/prompts'), api('/api/stores')]);
    setPrompts(promptData.prompts);
    setStores(storeData.stores);
    if (selectId) setSelectedId(selectId);
    else if (!selectedId && promptData.prompts[0]) setSelectedId(promptData.prompts[0].id);
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
    // initial load only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    const prompt = (prompts || []).find((item) => item.id === selectedId);
    if (prompt) {
      setCreating(false);
      setForm(toForm(prompt));
    }
  }, [selectedId, prompts]);

  const tags = useMemo(() => {
    const found = new Set();
    for (const prompt of prompts || []) {
      for (const item of prompt.tags || []) found.add(item);
    }
    return [...found];
  }, [prompts]);

  const visible = useMemo(
    () => (prompts || []).filter((prompt) => tag === 'all' || (prompt.tags || []).includes(tag)),
    [prompts, tag],
  );

  function patch(partial) {
    setForm((current) => ({ ...current, ...partial }));
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    const body = { ...form, kind: 'image', tags: form.tags };
    try {
      const saved = creating || !selectedId
        ? await api('/api/prompts', { method: 'POST', body })
        : await api(`/api/prompts/${selectedId}`, { method: 'PUT', body });
      setNotice('Image prompt saved.');
      setCreating(false);
      await load(saved.prompt.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!selectedId) return;
    if (!window.confirm('Delete this image prompt?')) return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/prompts/${selectedId}`, { method: 'DELETE' });
      setSelectedId(null);
      setForm(EMPTY);
      setNotice('Image prompt deleted.');
      const data = await api('/api/prompts');
      setPrompts(data.prompts);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <header className="page-head">
        <div>
          <p className="kicker">02 — Creatives</p>
          <h1>Prompts</h1>
          <p className="deck">Image creative prompts only. Title, description, and Google SEO title live on Copy. A job attaches every active image prompt that is global or tied to that shop.</p>
        </div>
        <button
          className="btn"
          type="button"
          onClick={() => {
            setCreating(true);
            setSelectedId(null);
            setForm(EMPTY);
            setNotice('');
          }}
        >
          New prompt
        </button>
      </header>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      <div className="filters">
        <button type="button" className={tag === 'all' ? 'on' : ''} onClick={() => setTag('all')}>all</button>
        {tags.map((item) => (
          <button key={item} type="button" className={tag === item ? 'on' : ''} onClick={() => setTag(item)}>{item}</button>
        ))}
      </div>
      {prompts === null ? <p className="muted">Loading prompts…</p> : null}
      <div className="editor-layout">
        <div className="prompt-list">
          {visible.length === 0 && prompts ? <p className="muted">No image prompts in this filter.</p> : null}
          {visible.map((prompt) => (
            <button
              key={prompt.id}
              type="button"
              className={`prompt-row ${prompt.id === selectedId ? 'on' : ''}`}
              onClick={() => setSelectedId(prompt.id)}
            >
              <strong>{prompt.name}</strong>
              <span>{(prompt.tags || []).join(', ') || 'no category'} · {prompt.store || 'all shops'} · {prompt.active ? 'active' : 'off'}</span>
            </button>
          ))}
        </div>
        <form className="panel" onSubmit={save}>
          <Field label="Name">
            <input value={form.name} onChange={(event) => patch({ name: event.target.value })} required />
          </Field>
          <div className="form-grid">
            <Field label="Category / tags" hint="Comma separated. women, men, shoes, home.">
              <input value={form.tags} onChange={(event) => patch({ tags: event.target.value })} />
            </Field>
            <Field label="Shop">
              <select value={form.store} onChange={(event) => patch({ store: event.target.value })}>
                <option value="">All shops</option>
                {stores.map((store) => (
                  <option key={store.slug} value={store.slug}>{store.name}</option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="Prompt">
            <textarea rows={10} value={form.body} onChange={(event) => patch({ body: event.target.value })} required />
          </Field>
          <label className="check">
            <input type="checkbox" checked={form.active} onChange={(event) => patch({ active: event.target.checked })} />
            Active
          </label>
          <div className="actions">
            <button className="btn" type="submit" disabled={busy}>{creating || !selectedId ? 'Create prompt' : 'Save prompt'}</button>
            {selectedId ? (
              <button className="btn danger" type="button" disabled={busy} onClick={remove}>Delete</button>
            ) : null}
          </div>
        </form>
      </div>
    </div>
  );
}
