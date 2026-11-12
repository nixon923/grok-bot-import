import { useEffect, useState } from 'react';
import { api } from './api.js';
import { money } from './format.js';
import { BrandOverrides } from './BrandOverrides.jsx';
import { Banner, Field } from './ui.jsx';

function emptyContext() {
  return { contextKey: '', brandNames: [], productTitles: [], descriptions: [] };
}

function toForm(brand) {
  const contexts = (brand.contexts || []).map((ctx) => ({
    contextKey: ctx.contextKey || '',
    brandNames: [...(ctx.brandNames || [])],
    productTitles: (ctx.productTitles || []).map((row) => ({ brandName: row.brandName, title: row.title })),
    descriptions: [...(ctx.descriptions || [])],
  }));
  return {
    contexts: contexts.length ? contexts : [emptyContext()],
    title_rules: brand.title_rules || '',
    description_tone: brand.description_tone || '',
    seo_pattern: brand.seo_pattern || '{title} | {brand}',
    category: brand.category || 'Apparel',
    aspect_ratio: brand.aspect_ratio || '1:1',
    variant_sort: brand.variant_sort || '',
  };
}

export function BrandPage() {
  // Names below are an optional pool. Intake invents a designer name unless brand mode is pool.
  const [stores, setStores] = useState([]);
  const [slug, setSlug] = useState('');
  const [store, setStore] = useState(null);
  const [form, setForm] = useState(null);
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

  function patchContext(index, partial) {
    setForm((current) => {
      const contexts = current.contexts.slice();
      contexts[index] = { ...contexts[index], ...partial };
      return { ...current, contexts };
    });
  }

  function patchTitles(index, titles) {
    patchContext(index, { productTitles: titles });
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await api(`/api/brands/${slug}`, { method: 'PUT', body: form });
      setForm(toForm(data.brand));
      setNotice('Brand saved for this shop. The next job uses these names and examples.');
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

  const nameCount = (form?.contexts || []).reduce((sum, ctx) => sum + ctx.brandNames.filter(Boolean).length, 0);

  return (
    <div>
      <header className="page-head">
        <div>
          <p className="kicker">04 — Names</p>
          <h1>Brand</h1>
          <p className="deck">Per shop. Each category has its own names, title examples, and description examples. Jobs pick the category that matches the product.</p>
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
          {store.market} · {store.language} · {store.currency_symbol} {store.currency}
          {form ? ` · ${nameCount} names` : ''}
          {' · '}
          <a href="#settings">Market and Shopify</a>
        </p>
      ) : null}
      {!form ? <p className="muted">Loading brand…</p> : (
        <form onSubmit={save}>
          {form.contexts.map((ctx, index) => (
            <section className="panel" key={`${slug}-${index}`}>
              <header className="row">
                <h2>{ctx.contextKey || 'Category'}</h2>
                {form.contexts.length > 1 ? (
                  <button
                    className="btn ghost"
                    type="button"
                    onClick={() => setForm((current) => ({
                      ...current,
                      contexts: current.contexts.filter((_, item) => item !== index),
                    }))}
                  >
                    Remove
                  </button>
                ) : null}
              </header>
              <Field label="Category" hint="Example: women:tops:All:All. Leave blank to use these names for any product.">
                <input value={ctx.contextKey} onChange={(event) => patchContext(index, { contextKey: event.target.value })} />
              </Field>
              <Field label="Brand names" hint="One name per line.">
                <textarea
                  rows={4}
                  value={ctx.brandNames.join('\n')}
                  onChange={(event) => patchContext(index, { brandNames: event.target.value.split('\n') })}
                />
              </Field>
              <div className="example-block">
                <div className="row">
                  <h3>Title examples</h3>
                  <button
                    className="btn ghost"
                    type="button"
                    onClick={() => patchTitles(index, [...ctx.productTitles, { brandName: ctx.brandNames.find(Boolean) || '', title: '' }])}
                  >
                    Add title
                  </button>
                </div>
                {ctx.productTitles.length === 0 ? <p className="muted">No title examples yet.</p> : null}
                {ctx.productTitles.map((row, rowIndex) => (
                  <div className="form-grid example-row" key={rowIndex}>
                    <input
                      aria-label="Example brand"
                      placeholder="Brand"
                      value={row.brandName}
                      onChange={(event) => {
                        const productTitles = ctx.productTitles.slice();
                        productTitles[rowIndex] = { ...row, brandName: event.target.value };
                        patchTitles(index, productTitles);
                      }}
                    />
                    <input
                      aria-label="Example title"
                      placeholder="Product title"
                      value={row.title}
                      onChange={(event) => {
                        const productTitles = ctx.productTitles.slice();
                        productTitles[rowIndex] = { ...row, title: event.target.value };
                        patchTitles(index, productTitles);
                      }}
                    />
                    <button
                      className="text-link"
                      type="button"
                      onClick={() => patchTitles(index, ctx.productTitles.filter((_, item) => item !== rowIndex))}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
              <div className="example-block">
                <div className="row">
                  <h3>Description examples</h3>
                  <button
                    className="btn ghost"
                    type="button"
                    onClick={() => patchContext(index, { descriptions: [...ctx.descriptions, ''] })}
                  >
                    Add description
                  </button>
                </div>
                <p className="muted">Prose, then bullets. One example per box.</p>
                {ctx.descriptions.map((text, rowIndex) => (
                  <div key={rowIndex}>
                    <textarea
                      rows={5}
                      aria-label="Description example"
                      value={text}
                      onChange={(event) => {
                        const descriptions = ctx.descriptions.slice();
                        descriptions[rowIndex] = event.target.value;
                        patchContext(index, { descriptions });
                      }}
                    />
                    <button
                      className="text-link"
                      type="button"
                      onClick={() => patchContext(index, {
                        descriptions: ctx.descriptions.filter((_, item) => item !== rowIndex),
                      })}
                    >
                      Remove description
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ))}
          <div className="actions">
            <button
              className="btn ghost"
              type="button"
              onClick={() => setForm((current) => ({ ...current, contexts: [...current.contexts, emptyContext()] }))}
            >
              Add category
            </button>
            <button className="btn" type="submit" disabled={busy}>Save brand</button>
          </div>
          <details className="panel">
            <summary>Listing defaults</summary>
            <div className="form-grid">
              <Field label="Default Shopify category">
                <input value={form.category} onChange={(event) => setForm((current) => ({ ...current, category: event.target.value }))} />
              </Field>
              <Field label="Image aspect">
                <input value={form.aspect_ratio} onChange={(event) => setForm((current) => ({ ...current, aspect_ratio: event.target.value }))} />
              </Field>
            </div>
            <Field label="Variant sort" hint="Example: Size: XS,S,M,L,XL; Color: as listed">
              <input value={form.variant_sort} onChange={(event) => setForm((current) => ({ ...current, variant_sort: event.target.value }))} />
            </Field>
          </details>
        </form>
      )}

      <BrandOverrides
        slug={slug}
        names={(form?.contexts || []).flatMap((ctx) => ctx.brandNames || [])}
      />

      <section className="panel preview">
        <h2>Try a listing</h2>
        <p className="muted">Template only, so it does not spend a Gemini call. It still shows which category and name the desk would pick.</p>
        <Field label="Keyword title">
          <input value={keyword} onChange={(event) => setKeyword(event.target.value)} />
        </Field>
        <button className="btn ghost" type="button" disabled={busy || !slug || !form} onClick={runPreview}>Write a sample</button>
        {preview ? (
          <div className="preview-out">
            <p className="meta">
              {preview.store} · {preview.market} · {preview.language}
              {preview.copy.brand_context ? ` · ${preview.copy.brand_context}` : ''}
              {preview.copy.brand_name ? ` · ${preview.copy.brand_name}` : ''}
              {' · '}{preview.copy.source}
            </p>
            <h3>{preview.copy.chosen_title}</h3>
            <p className="muted">{preview.copy.seo_title}</p>
            <p className="price">{money(preview.pricing.currency_symbol, preview.pricing.retail)} <small>{preview.pricing.currency}</small></p>
            <div className="prose" dangerouslySetInnerHTML={{ __html: preview.copy.description_html }} />
          </div>
        ) : null}
      </section>
    </div>
  );
}
