import { useEffect, useState } from 'react';
import { snapUpToCharmPrice, isCharmPrice } from '../server/charmPricing.js';

const TIERS = [['deep', '49%'], ['mid', '30%'], ['light', '10%'], ['none', 'No compare']];

export function ProductPanel({ product, onClose, onPrev, onNext, onChanged }) {
  const [title, setTitle] = useState(product.title || '');
  const [seo, setSeo] = useState(product.seo_title || '');
  const [price, setPrice] = useState(product.price ?? '');
  const [description, setDescription] = useState(product.description || '');
  const [color, setColor] = useState(product.colors?.[0] || '');
  const [size, setSize] = useState(product.sizes?.[0] || '');
  const quote = liveQuote(price, product.cogs, product.shipping || 0);

  useEffect(() => {
    setTitle(product.title || '');
    setSeo(product.seo_title || '');
    setPrice(product.price ?? '');
    setDescription(product.description || '');
  }, [product.id]);

  useEffect(() => {
    function onKey(event) {
      const tag = event.target?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA';
      if (event.key === 'Escape') onClose();
      if (typing) return;
      if (event.key === 'a' || event.key === 'A') product.onApprove?.();
      if (event.key === 's' || event.key === 'S') product.onSkip?.();
      if (event.key === 'ArrowLeft') onPrev?.();
      if (event.key === 'ArrowRight') onNext?.();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [product, onClose, onPrev, onNext]);

  const images = product.images?.length ? product.images : [product.image].filter(Boolean);

  return (
    <section className="product-panel" aria-label="Product">
      <div className="gallery">
        {images.map((src, index) => (
          <figure key={`${src}-${index}`}>
            <img src={src} alt="" />
            {product.onRegenerate ? (
              <button type="button" onClick={() => product.onRegenerate(index, color)}>Regenerate</button>
            ) : null}
          </figure>
        ))}
      </div>
      <div className="product-fields">
        <label>Title<input value={title} onChange={(event) => setTitle(event.target.value)} /></label>
        <label>SEO title<input value={seo} onChange={(event) => setSeo(event.target.value)} /></label>
        <label>Price<input value={price} onChange={(event) => setPrice(event.target.value)} onBlur={() => setPrice(snapUpToCharmPrice(price))} /></label>
        <p>Compare-at {product.compare_at ?? '—'}</p>
        <p>COGS {product.cogs ?? '—'}</p>
        <p>BEROAS {quote.beroas ?? '—'} · {quote.cogs_pct ?? '—'}% COGS</p>
        {product.compare_tier ? (
          <div className="seg">
            {TIERS.map(([id, label]) => (
              <button key={id} type="button" className={product.compare_tier === id ? 'on' : ''} onClick={() => product.onTier?.(id)}>{label}</button>
            ))}
          </div>
        ) : null}
        <div className="pills">
          {(product.colors || []).map((item) => (
            <button key={item} type="button" className={color === item ? 'on' : ''} onClick={() => setColor(item)}>{item}</button>
          ))}
          {(product.sizes || []).map((item) => (
            <button key={item} type="button" className={`${size === item ? 'on' : ''} ${product.oos?.includes(item) ? 'oos' : ''}`} onClick={() => setSize(item)}>{item}</button>
          ))}
        </div>
        <label>Description<textarea value={description} onChange={(event) => setDescription(event.target.value)} /></label>
        {product.size_chart ? <p>{product.size_chart}</p> : null}
        <div className="sheet-row">
          <button type="button" className="send" onClick={() => product.onApprove?.()}>Approve</button>
          <button type="button" onClick={() => product.onSkip?.()}>Skip</button>
          <button type="button" onClick={onClose}>Close</button>
        </div>
      </div>
    </section>
  );
}

function liveQuote(price, cogs, shipping) {
  const sale = Number(price);
  const cost = Number(cogs);
  if (!(sale > 0)) return { beroas: null, cogs_pct: null };
  const gross = sale + Number(shipping || 0);
  const fees = gross * 0.029 + 0.3;
  const net = gross - fees;
  const profit = net - cost;
  return {
    beroas: profit > 0 ? Math.round((net / profit) * 100) / 100 : null,
    cogs_pct: gross > 0 ? Math.round((cost / gross) * 1000) / 10 : null,
    charm: isCharmPrice(sale),
  };
}

export function Tile({ title, price, compare, image, onClick }) {
  return (
    <button type="button" className="pcard" onClick={onClick}>
      <span className="frame">{image ? <img src={image} alt="" /> : <span className="ph" />}</span>
      <span className="meta"><span>{title}</span></span>
      <span className="prices"><span>{price ?? '—'}</span>{compare ? <s>{compare}</s> : null}</span>
    </button>
  );
}
