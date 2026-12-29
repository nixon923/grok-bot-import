import { useMemo, useState } from 'react';
import { api } from '../api.js';
import { Icon } from '../ui.jsx';
import { Btn, CopyBtn, toast } from './parts.jsx';

// Sample reviews: design placeholders so designers can lay out the review
// section before launch. The export is marked (comment, data attribute and a
// "Sample" label that is on by default) and the Approval check flags it on pages.

export function reviewsKey(product) {
  const raw = String(product?.id || product?.title || 'product').toLowerCase();
  const slug = raw.replace(/^gid:\/\/shopify\/product\//, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return `reviews:${slug || 'product'}`;
}

export function parseReviews(html) {
  if (!html) return [];
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  return [...doc.querySelectorAll('article')].map((a) => ({
    rating: Math.min(5, Math.max(1, Number(a.dataset.rating) || 5)),
    name: a.dataset.name || '',
    location: a.dataset.location || '',
    date: a.dataset.date || '',
    size: a.dataset.size || '',
    title: a.querySelector('h4,h3,strong')?.textContent?.trim() || '',
    body: [...a.querySelectorAll('p')].map((p) => p.textContent.trim()).filter(Boolean).join('\n\n'),
  })).filter((r) => r.body || r.title);
}

function Stars({ n, size = 12 }) {
  return (
    <span className="kit-stars" aria-label={`${n} out of 5`}>
      {[1, 2, 3, 4, 5].map((i) => (
        <svg key={i} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.6l1.9 4.2 4.5.4-3.4 3 1 4.5L8 11.4l-4 2.3 1-4.5-3.4-3 4.5-.4z" fill={i <= n ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1" /></svg>
      ))}
    </span>
  );
}

function niceDate(text) {
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? text : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A Shopify section (sections/sample-reviews.liquid). Marked as a placeholder. */
export function reviewsSection(product, reviews, photos) {
  const avg = reviews.length ? (reviews.reduce((s, r) => s + r.rating, 0) / reviews.length) : 0;
  const star = (n) => '★★★★★'.slice(0, n) + '☆☆☆☆☆'.slice(0, 5 - n);
  const cards = reviews.map((r, i) => {
    const photo = photos[i] ? `\n      <img class="sr-photo" src="${esc(photos[i])}" alt="" loading="lazy">` : '';
    return `    <article class="sr-card">
      <div class="sr-top"><span class="sr-stars">${star(r.rating)}</span><span class="sr-date">${esc(niceDate(r.date))}</span></div>
      <p class="sr-name">${esc(r.name)}${r.location ? ` <span>· ${esc(r.location)}</span>` : ''}</p>
      ${r.title ? `<h4 class="sr-title">${esc(r.title)}</h4>` : ''}
      <p class="sr-body">${esc(r.body).replace(/\n\n/g, '<br><br>')}</p>${r.size ? `\n      <p class="sr-size">Size bought: ${esc(r.size)}</p>` : ''}${photo}
    </article>`;
  }).join('\n');
  return `{%- comment -%} Store Kit sample reviews: DESIGN PLACEHOLDER for ${esc(product.title)}. Replace with real reviews (your review app) before launch. {%- endcomment -%}
<section class="sample-reviews" data-kit-placeholder="reviews">
  <div class="sr-head">
    <h2>{{ section.settings.heading }}</h2>
    {%- if section.settings.show_sample_label -%}<span class="sr-label">Sample reviews</span>{%- endif -%}
    <p class="sr-avg"><span class="sr-stars">${star(Math.round(avg))}</span> ${avg.toFixed(1)} · ${reviews.length} reviews</p>
  </div>
  <div class="sr-grid">
${cards}
  </div>
</section>
<style>
  .sample-reviews { max-width: 1200px; margin: 0 auto; padding: 48px 20px; }
  .sr-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 12px; margin-bottom: 24px; }
  .sr-head h2 { margin: 0; }
  .sr-label { font-size: 11px; letter-spacing: .04em; text-transform: uppercase; padding: 2px 8px; border: 1px solid currentColor; border-radius: 99px; opacity: .6; }
  .sr-avg { margin: 0 0 0 auto; }
  .sr-stars { letter-spacing: 1px; }
  .sr-grid { columns: 3 280px; column-gap: 20px; }
  .sr-card { break-inside: avoid; margin: 0 0 20px; padding: 20px; border: 1px solid rgba(0,0,0,.08); border-radius: 8px; }
  .sr-top { display: flex; justify-content: space-between; font-size: 13px; }
  .sr-date { opacity: .6; }
  .sr-name { font-weight: 600; margin: 8px 0 4px; }
  .sr-name span { font-weight: 400; opacity: .6; }
  .sr-title { margin: 8px 0 4px; }
  .sr-body { margin: 0; line-height: 1.55; }
  .sr-size { font-size: 13px; opacity: .6; margin: 10px 0 0; }
  .sr-photo { width: 100%; margin-top: 12px; border-radius: 6px; }
</style>
{% schema %}
{
  "name": "Sample reviews",
  "settings": [
    { "type": "text", "id": "heading", "label": "Heading", "default": "Customer reviews" },
    { "type": "checkbox", "id": "show_sample_label", "label": "Show \\"Sample reviews\\" label", "default": true }
  ],
  "presets": [{ "name": "Sample reviews (placeholder)" }]
}
{% endschema %}
`;
}

export function SampleReviews({ kit, products, images }) {
  const [pickedId, setPickedId] = useState('');
  const [count, setCount] = useState(8);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const product = products.find((p) => (p.id || p.image_url) === pickedId) || products[0];
  const key = product ? reviewsKey(product) : '';
  const doc = kit.state?.docs?.find((d) => d.key === key);
  const working = doc && ['queued', 'writing'].includes(doc.status);
  const reviews = useMemo(() => parseReviews(doc?.html), [doc?.html]);
  const photos = useMemo(() => (images || [])
    .filter((i) => i.status === 'done' && product && (i.product?.id === product.id || i.product?.title === product.title))
    .map((i) => new URL(i.url, window.location.href).href), [images, product]);
  const avg = reviews.length ? reviews.reduce((s, r) => s + r.rating, 0) / reviews.length : 0;

  if (!kit.id) {
    return (
      <section className="kit-card kit-reviews">
        <header className="kit-card-head"><h3>Sample reviews</h3><span className="kit-muted">placeholders for design mockups</span></header>
        <p className="kit-muted small">Claude writes these from your brand facts. Link this store to a brand in <a href="#approve">Approval</a> (Store → Shopify store) first.</p>
      </section>
    );
  }

  const write = async () => {
    setBusy(true);
    try {
      const out = await api(`/api/kit/brands/${kit.id}/reviews`, { method: 'POST', body: { product, count, note } });
      kit.apply(out);
      toast(out.task.mode === 'api' ? 'Claude is writing' : 'Sent to Claude');
    } catch (e) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };

  return (
    <section className="kit-card kit-reviews">
      <header className="kit-card-head">
        <h3>Sample reviews</h3>
        <span className="kit-tag-sample">Placeholder</span>
        <span className="kit-muted">for designers before launch, with this product&rsquo;s photos</span>
      </header>
      {!products.length ? (
        <p className="kit-muted small">Pick products above. Claude writes reviews for each one, and the photos you make here go in them.</p>
      ) : (
        <>
          <div className="kit-reviews-bar">
            {products.length > 1 ? (
              <select className="kit-input" value={product ? product.id || product.image_url : ''} onChange={(e) => setPickedId(e.target.value)} aria-label="Product">
                {products.map((p) => <option key={p.id || p.image_url} value={p.id || p.image_url}>{p.title}</option>)}
              </select>
            ) : <span className="kit-reviews-product">{product.image_url ? <img src={product.image_url} alt="" /> : null}{product.title}</span>}
            <select className="kit-input slim-select" value={count} onChange={(e) => setCount(Number(e.target.value))} aria-label="How many">
              {[4, 6, 8, 12, 16, 20].map((n) => <option key={n} value={n}>{n} reviews</option>)}
            </select>
            <input className="kit-input grow" placeholder="Anything to mention? (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
            <Btn icon="wand" kind={reviews.length ? 'ghost' : 'primary'} busy={busy} disabled={working} onClick={write}>{reviews.length ? 'Rewrite' : 'Write'}</Btn>
          </div>
          {working ? <p className="kit-muted small"><span className="kit-pulse inline" /> Waiting for Claude… say &ldquo;Write my pending Store Kit pages&rdquo; in Claude.</p> : null}
          {reviews.length ? (
            <>
              <div className="kit-reviews-sum">
                <strong>{avg.toFixed(1)}</strong><Stars n={Math.round(avg)} size={14} /><span className="kit-muted">{reviews.length} reviews · {photos.length} with photos</span>
                <span className="kit-head-spacer" />
                <CopyBtn text={() => reviewsSection(product, reviews, photos)} label="Copy section" />
              </div>
              <div className="kit-reviews-grid">
                {reviews.map((r, i) => (
                  <article key={`${r.name}-${i}`} className="kit-review">
                    <div className="kit-review-top"><Stars n={r.rating} /><span>{niceDate(r.date)}</span></div>
                    <p className="kit-review-name">{r.name}{r.location ? <span> · {r.location}</span> : null}</p>
                    {r.title ? <h4>{r.title}</h4> : null}
                    <p className="kit-review-body">{r.body}</p>
                    {r.size ? <p className="kit-review-size">Size bought: {r.size}</p> : null}
                    {photos[i] ? <img src={photos[i]} alt="" loading="lazy" /> : null}
                  </article>
                ))}
              </div>
              <p className="kit-foot-note"><Icon name="alert" size={11} /> Placeholder content for mockups. The section is marked and shows a &ldquo;Sample reviews&rdquo; label by default. Swap in your review app before the store goes live or you request a GMC review.</p>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
