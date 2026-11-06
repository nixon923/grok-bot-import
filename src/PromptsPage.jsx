import { useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { Banner, Field } from './ui.jsx';

const EMPTY = { name: '', kind: 'copy', store: '', tags: '', body: '', active: true };

function toForm(prompt) {
  return {
    name: prompt.name,
    kind: prompt.kind,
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
  const [kind, setKind] = useState('all');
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

  const visible = useMemo(
    () => (prompts || []).filter((prompt) => kind === 'all' || prompt.kind === kind),
    [prompts, kind],
  );

  function patch(partial) {
    setForm((current) => ({ ...current, ...partial }));
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    const body = { ...form, tags: form.tags };
    try {
      const saved = creating || !selectedId
        ? await api('/api/prompts', { method: 'POST', body })
        : await api(`/api/prompts/${selectedId}`, { method: 'PUT', body });
      setNotice('Prompt saved. Active prompts for a shop are loaded on the next job.');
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
    if (!window.confirm('Delete this prompt?')) return;
    setBusy(true);
    setError('');
    try {
      await api(`/api/prompts/${selectedId}`, { method: 'DELETE' });
      setSelectedId(null);
      setForm(EMPTY);
      setNotice('Prompt deleted.');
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
          <p className="kicker">02 — Library</p>
          <h1>Prompts</h1>
          <p className="deck">Image, copy, and SEO instructions. A job loads every active prompt that is global or tied to that candidate’s shop.</p>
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
        {['all', 'copy', 'seo', 'image'].map((item) => (
          <button key={item} type="button" className={kind === item ? 'on' : ''} onClick={() => setKind(item)}>{item}</button>
        ))}
      </div>
      {prompts === null ? <p className="muted">Loading prompts…</p> : null}
      <div className="editor-layout">
        <div className="prompt-list">
          {visible.length === 0 && prompts ? <p className="muted">No prompts in this filter.</p> : null}
          {visible.map((prompt) => (
            <button
              key={prompt.id}
              type="button"
              className={`prompt-row ${prompt.id === selectedId ? 'on' : ''}`}
              onClick={() => setSelectedId(prompt.id)}
            >
              <strong>{prompt.name}</strong>
              <span>{prompt.kind} · {prompt.store || 'all shops'} · {prompt.active ? 'active' : 'off'}</span>
            </button>
          ))}
        </div>
        <form className="panel" onSubmit={save}>
          <Field label="Name">
            <input value={form.name} onChange={(event) => patch({ name: event.target.value })} required />
          </Field>
          <div className="form-grid">
            <Field label="Kind">
              <select value={form.kind} onChange={(event) => patch({ kind: event.target.value })}>
                <option value="copy">copy</option>
                <option value="seo">seo</option>
                <option value="image">image</option>
              </select>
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
          <Field label="Tags" hint="Comma separated. Flat tags only.">
            <input value={form.tags} onChange={(event) => patch({ tags: event.target.value })} />
          </Field>
          <Field label="Body">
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
