import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner, Field } from './ui.jsx';

const SETS = [
  ['listing', 'Listing', 'Storefront titles and descriptions. One system prompt and one user prompt.'],
  ['seo', 'SEO title', 'Google Shopping title only. Separate from the storefront name.'],
];

export function CopyPage() {
  const [sets, setSets] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');

  useEffect(() => {
    api('/api/copy-prompts')
      .then((data) => setSets(data))
      .catch((err) => setError(err.message));
  }, []);

  function patch(id, field, value) {
    setSets((current) => ({ ...current, [id]: { ...current[id], [field]: value } }));
  }

  async function save(event) {
    event.preventDefault();
    setBusy('save');
    setError('');
    setNotice('');
    try {
      const saved = await api('/api/copy-prompts', { method: 'PUT', body: sets });
      setSets(saved);
      setNotice('Copy prompts saved. The next job sends this listing set, then the SEO title set.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function restore(id) {
    setBusy(id);
    setError('');
    setNotice('');
    try {
      const saved = await api(`/api/copy-prompts/${id}/restore`, { method: 'POST' });
      setSets(saved);
      setNotice('Restored the seeded prompt text.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  return (
    <div>
      <header className="page-head">
        <div>
          <p className="kicker">03 — Listing</p>
          <h1>Copy</h1>
          <p className="deck">Title, description, and Google SEO title. These are not image prompts. A job fills the {'{{PLACEHOLDERS}}'} and sends the listing set, then the SEO title set. With no Gemini or Vertex key, the desk uses its market template.</p>
        </div>
      </header>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      {!sets ? <p className="muted">Loading copy prompts…</p> : (
        <form onSubmit={save}>
          {SETS.map(([id, title, deck]) => (
            <section className="panel" key={id}>
              <header className="row">
                <h2>{title}</h2>
                <button className="btn ghost" type="button" disabled={busy === id} onClick={() => restore(id)}>Restore seeded text</button>
              </header>
              <p className="muted">{deck}</p>
              <Field label="System prompt">
                <textarea rows={14} value={sets[id].system_prompt} onChange={(event) => patch(id, 'system_prompt', event.target.value)} required />
              </Field>
              <Field label="User prompt">
                <textarea rows={8} value={sets[id].user_prompt} onChange={(event) => patch(id, 'user_prompt', event.target.value)} required />
              </Field>
            </section>
          ))}
          <button className="btn" type="submit" disabled={busy === 'save'}>Save copy prompts</button>
        </form>
      )}
    </div>
  );
}
