import { useState } from 'react';
import { api } from './api.js';

export function ImagePanel({ row, onUpdated }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const curation = row.curation;
  const generation = row.generation;
  const images = [
    ...(generation?.status === 'passed' && generation.url ? [{
      id: 'generated',
      url: generation.url,
      role: 'generated',
      keep: true,
      reasons: ['Passed vision QA.'],
      locked: true,
    }] : []),
    ...((curation?.kept || []).map((item) => ({ ...item, keep: true }))),
    ...((curation?.dropped || []).map((item) => ({ ...item, keep: false }))),
  ];

  async function prepare() {
    setBusy(true);
    setError('');
    try {
      const data = await api(`/api/candidates/${row.id}/prepare`, { method: 'POST', body: {} });
      onUpdated(data.candidate);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function toggle(image) {
    if (image.locked) return;
    setError('');
    try {
      const data = await api(`/api/candidates/${row.id}/curation`, {
        method: 'PUT',
        body: { id: image.id, keep: !image.keep },
      });
      onUpdated(data.candidate);
    } catch (err) {
      setError(err.message);
    }
  }

  async function swap(index) {
    setError('');
    try {
      const data = await api(`/api/candidates/${row.id}/copy`, { method: 'PUT', body: { index } });
      onUpdated(data.candidate);
    } catch (err) {
      setError(err.message);
    }
  }

  const qa = generation?.status;
  return (
    <section className="image-panel" aria-label="Image review">
      <header className="row">
        <h2>{row.keyword_title}</h2>
        <button className="btn" type="button" disabled={busy} onClick={prepare}>
          {busy ? 'Working…' : 'Prepare images'}
        </button>
      </header>
      {error ? <p className="banner bad">{error}</p> : null}
      <p className="muted">
        {row.generate_images ? 'Generate images is on. A passing image is placed first.' : 'Rip mode. Generate images is off, so only the curated supplier set is published.'}
        {row.image_status ? ` · ${row.image_status.replace('_', ' ')}` : ''}
        {curation?.model ? ` · ${curation.model}` : ''}
      </p>
      {qa ? (
        <p className={`qa ${qa === 'passed' ? 'good' : qa === 'needs_review' ? 'warn' : ''}`}>
          QA {qa === 'passed' ? 'passed' : qa === 'needs_review' ? 'needs review' : qa}
          {(generation.reasons || []).length ? ` — ${generation.reasons.join(' ')}` : ''}
          {generation.attempts?.length ? ` · ${generation.attempts.length} attempt${generation.attempts.length === 1 ? '' : 's'}` : ''}
        </p>
      ) : null}
      {images.length ? (
        <div className="thumbs">
          {images.map((image) => (
            <figure key={image.id} className={image.keep ? 'keep' : 'drop'}>
              <img src={image.url} alt="" />
              <figcaption>
                <strong>{image.role || 'image'}</strong>
                {image.reference ? ' · reference' : ''}
                <span>{(image.reasons || []).join(' ')}</span>
                {image.locked ? null : (
                  <button type="button" className="btn ghost" onClick={() => toggle(image)}>
                    {image.keep ? 'Drop' : 'Keep'}
                  </button>
                )}
              </figcaption>
            </figure>
          ))}
        </div>
      ) : <p className="muted">No curated set yet. Prepare images scores the supplier photos and crops the ones that stay.</p>}
      {(row.copy_options?.runners_up || []).length ? (
        <div className="copy-alts">
          <p>Best title score {row.copy_options.score}. Other titles:</p>
          {row.copy_options.runners_up.map((item, index) => (
            <button key={index} type="button" className="btn ghost" onClick={() => swap(index)}>
              Use “{item.chosen_title}” ({item.score})
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
