import { useEffect, useState } from 'react';
import { api } from './api.js';
import { money } from './format.js';
import { Banner, Field } from './ui.jsx';

const BLANK = {
  names: '',
  title_rules: '',
  description_tone: '',
  seo_pattern: '{title} | {brand}',
  category: 'Apparel',
  aspect_ratio: '1:1',
  variant_sort: 'Size: XS,S,M,L,XL,XXL,One Size; Color: as listed',
};

function toForm(brand) {
  return {
    names: (brand.names || []).join('\n'),
    title_rules: brand.title_rules || '',
    description_tone: brand.description_tone || '',
    seo_pattern: brand.seo_pattern || '{title} | {brand}',
    category: brand.category || 'Apparel',
    aspect_ratio: brand.aspect_ratio || '1:1',
    variant_sort: brand.variant_sort || '',
  };
}

export function BrandPage() {
  const [stores, setStores] = useState([]);
  const [slug, setSlug] = useState('');
  const [store, setStore] = useState(null);
  const [form, setForm] = useState(BLANK);
  const [keyword, setKeyword] = useState("Women's Wool Blend Crewneck Sweater");
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api('/api/stores')
      .then((data) => {
        setStores(data.stores);
        setSlug((current) => current || data.stores[0]?.slug || '');
      })
      .catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    if (!slug) return;
    let cancel = false;
    setPreview(null);
    api(`/api/brands/${slug}`)
      .then((data) => {
        if (cancel) return;
        setStore(data.store);
        setForm(toForm(data.brand));
      })
      .catch((err) => {
        if (!cancel) setError(err.message);
      });
    return () => {
      cancel = true;
    };
  }, [slug]);

  function patch(partial) {
    setForm((current) => ({ ...current, ...partial }));
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api(`/api/brands/${slug}`, { method: 'PUT', body: form });
      setNotice('Brand voice saved. The next job for this shop will use it.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function runPreview() {
    setBusy(true);
    setError('');
    try {
      const data = await api(`/api/stores/${slug}/preview`, {
        method: 'POST',
        body: {
          keyword_title: keyword,
          force_stub: true,
          cost_cny: 45,
          margin_pct: 55,
          brand: form,
          variant_map: { Color: ['Black', 'Gray'], Size: ['S', 'M'] },
        },
      });
      setPreview(data);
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
          <p className="kicker">03 — Voice</p>
          <h1>Brand</h1>
          <p className="deck">Each shop has its own name pool, title rules, and tone. Jobs read the shop on the candidate. Bots do not switch shops.</p>
        </div>
      </header>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      <div className="filters">
        {stores.map((item) => (
          <button key={item.slug} type="button" className={slug === item.slug ? 'on' : ''} onClick={() => setSlug(item.slug)}>
            {item.name}
          </button>
        ))}
      </div>
      {store ? (
        <p className="meta strip">
          {store.market} · {store.language} · {store.currency_symbol} {store.currency} · VAT {store.vat_pct}% · duty {store.duty_pct}%
          {' · '}
          <a href="#settings">Edit market and Shopify</a>
        </p>
      ) : null}
      {!slug ? <p className="muted">Loading shops…</p> : (
        <form className="panel" onSubmit={save}>
          <Field label="Brand names" hint="One name per line. The desk picks one per product.">
            <textarea rows={4} value={form.names} onChange={(event) => patch({ names: event.target.value })} />
          </Field>
          <Field label="Title rules">
            <textarea rows={4} value={form.title_rules} onChange={(event) => patch({ title_rules: event.target.value })} />
          </Field>
          <Field label="Description tone">
            <textarea rows={4} value={form.description_tone} onChange={(event) => patch({ description_tone: event.target.value })} />
          </Field>
          <div className="form-grid">
            <Field label="SEO pattern" hint="Tokens: {title} {brand} {market} {category}" className="span-2">
              <input value={form.seo_pattern} onChange={(event) => patch({ seo_pattern: event.target.value })} />
            </Field>
            <Field label="Default Shopify category">
              <input value={form.category} onChange={(event) => patch({ category: event.target.value })} />
            </Field>
            <Field label="Image aspect">
              <input value={form.aspect_ratio} onChange={(event) => patch({ aspect_ratio: event.target.value })} />
            </Field>
          </div>
          <Field label="Variant sort" hint="Example: Size: XS,S,M,L,XL; Color: as listed">
            <input value={form.variant_sort} onChange={(event) => patch({ variant_sort: event.target.value })} />
          </Field>
          <div className="actions">
            <button className="btn" type="submit" disabled={busy}>Save voice</button>
          </div>
        </form>
      )}

      <section className="panel preview">
        <h2>Try the voice</h2>
        <p className="muted">Uses this form and the saved market profile. Template only, so it does not spend a Gemini call.</p>
        <Field label="Keyword title">
          <input value={keyword} onChange={(event) => setKeyword(event.target.value)} />
        </Field>
        <button className="btn ghost" type="button" disabled={busy || !slug || !form.names.trim()} onClick={runPreview}>Write a sample</button>
        {preview ? (
          <div className="preview-out">
            <p className="meta">{preview.store} · {preview.market} · {preview.language} · {preview.copy.source}</p>
            <h3>{preview.copy.chosen_title}</h3>
            <p className="muted">{preview.copy.seo_title}</p>
            <p className="price">{money(preview.pricing.currency_symbol, preview.pricing.retail)} <small>{preview.pricing.currency}</small></p>
            <div className="prose" dangerouslySetInnerHTML={{ __html: preview.copy.description_html }} />
            <p className="muted">Prompts: {preview.prompts.map((prompt) => prompt.name).join(', ') || 'none'}</p>
          </div>
        ) : null}
      </section>
    </div>
  );
}
