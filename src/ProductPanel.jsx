import { useEffect, useState } from 'react';
import { snapUpToCharmPrice } from '../server/charmPricing.js';

const TIERS = [['deep', '49%'], ['mid', '30%'], ['light', '10%'], ['none', 'No compare']];
const SWATCH = {
  navy: '#1d2a44',
  olive: '#4e5536',
  khaki: '#c2b280',
  black: '#1a1a1a',
  bone: '#e6e0d4',
  cream: '#f3efe6',
  brown: '#6b4226',
  blue: '#3d5a80',
};

export function ProductPanel({ product, onClose, onPrev, onNext }) {
  const [title, setTitle] = useState(product.title || '');
  const [seo, setSeo] = useState(product.seo_title || '');
  const [price, setPrice] = useState(product.price ?? '');
  const [description, setDescription] = useState(product.description || '');
  const [edit, setEdit] = useState('');
  const [color, setColor] = useState(product.colors?.[0]?.name || product.colors?.[0] || '');
  const [size, setSize] = useState(product.sizes?.[0] || '');
  const [shot, setShot] = useState(0);
  const quote = liveQuote(price, product.cogs, product.shipping || 0);
  const images = product.images?.length ? product.images : [product.image].filter(Boolean);
  const active = images[Math.min(shot, Math.max(images.length - 1, 0))];

  useEffect(() => {
    setTitle(product.title || '');
    setSeo(product.seo_title || '');
    setPrice(product.price ?? '');
    setDescription(product.description || '');
    setEdit('');
    setShot(0);
    setColor(product.colors?.[0]?.name || product.colors?.[0] || '');
    setSize(product.sizes?.[0] || '');
  }, [product.id]);

  useEffect(() => {
    function onKey(event) {
      const tag = event.target?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA';
      if (event.key === 'Escape') {
        if (edit) setEdit('');
        else onClose?.();
      }
      if (typing) return;
      if (event.key === 'a' || event.key === 'A') product.onApprove?.();
      if (event.key === 's' || event.key === 'S') product.onSkip?.();
      if (event.key === 'ArrowLeft') onPrev?.();
      if (event.key === 'ArrowRight') onNext?.();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [product, onClose, onPrev, onNext, edit]);

  return (
    <section className="product-panel" aria-label="Product">
      <div className="pdp-gallery">
        {active ? <img className="pdp-main" src={active} alt="" referrerPolicy="no-referrer" /> : <span className="pdp-main ph" />}
        {images.length ? (
          <div className="pdp-thumbs">
            {images.map((src, index) => (
              <button key={`${src}-${index}`} type="button" className={index === shot ? 'on' : ''} onClick={() => setShot(index)}>
                <img src={src} alt="" referrerPolicy="no-referrer" />
                {product.onRegenerate ? (
                  <span className="regen" onClick={(event) => { event.stopPropagation(); product.onRegenerate(index, color); }}>Regen</span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <div className="pdp-buy">
        {edit === 'title' ? (
          <input className="pdp-title-input" value={title} autoFocus onChange={(event) => setTitle(event.target.value)} onBlur={() => setEdit('')} />
        ) : (
          <h2 className="pdp-title" onClick={() => setEdit('title')}>{title || 'Untitled'}</h2>
        )}
        {edit === 'seo' ? (
          <input className="pdp-seo-input" value={seo} autoFocus onChange={(event) => setSeo(event.target.value)} onBlur={() => setEdit('')} />
        ) : (
          <p className="pdp-seo" onClick={() => setEdit('seo')}>{seo || 'SEO title'}</p>
        )}
        <p className="pdp-price">
          {edit === 'price' ? (
            <input
              value={price}
              autoFocus
              onChange={(event) => setPrice(event.target.value)}
              onBlur={() => { setPrice(snapUpToCharmPrice(price)); setEdit(''); }}
            />
          ) : (
            <strong onClick={() => setEdit('price')}>{money(price)}</strong>
          )}
          {product.compare_at ? <s>{money(product.compare_at)}</s> : null}
        </p>
        <p className="pdp-stats">
          <span>COGS {money(product.cogs)}</span>
          <span>BEROAS {quote.beroas ?? '—'}</span>
          <span>{quote.cogs_pct ?? '—'}% COGS</span>
        </p>
        {product.compare_tier ? (
          <div className="seg pdp-tiers">
            {TIERS.map(([id, label]) => (
              <button key={id} type="button" className={product.compare_tier === id ? 'on' : ''} onClick={() => product.onTier?.(id)}>{label}</button>
            ))}
          </div>
        ) : null}
        {product.colors?.length ? (
          <div className="swatches" role="listbox" aria-label="Colour">
            {product.colors.map((item) => {
              const name = item.name || item;
              const hex = item.hex || SWATCH[String(name).toLowerCase()] || '#888';
              return (
                <button key={name} type="button" className={`swatch ${color === name ? 'on' : ''}`} style={{ background: hex }} aria-label={name} title={name} onClick={() => setColor(name)} />
              );
            })}
          </div>
        ) : null}
        {product.sizes?.length ? (
          <div className="size-pills">
            {product.sizes.map((item) => (
              <button key={item} type="button" className={`${size === item ? 'on' : ''} ${product.oos?.includes(item) ? 'oos' : ''}`} onClick={() => setSize(item)}>{item}</button>
            ))}
          </div>
        ) : null}
        {edit === 'description' ? (
          <textarea value={description} autoFocus rows={6} onChange={(event) => setDescription(event.target.value)} onBlur={() => setEdit('')} />
        ) : (
          <div className="prose" onClick={() => setEdit('description')} dangerouslySetInnerHTML={{ __html: description || '<p></p>' }} />
        )}
        {product.size_chart?.length ? <SizeTable rows={product.size_chart} /> : null}
        <div className="pdp-actions">
          <button type="button" className="approve" onClick={() => product.onApprove?.()}>Approve</button>
          <button type="button" className="skip-quiet" onClick={() => product.onSkip?.()}>Skip</button>
        </div>
      </div>
    </section>
  );
}

function SizeTable({ rows }) {
  const keys = Object.keys(rows[0] || {});
  return (
    <table className="size-table">
      <thead>
        <tr>{keys.map((key) => <th key={key}>{key}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index}>{keys.map((key) => <td key={key}>{row[key]}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return value || '—';
  return `$${n.toFixed(2)}`;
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
  };
}

export function Tile({ title, price, compare, image, onClick }) {
  return (
    <button type="button" className="pcard" onClick={onClick}>
      <span className="frame">{image ? <img src={image} alt="" referrerPolicy="no-referrer" /> : <span className="ph" />}</span>
      <span className="meta"><span>{title}</span></span>
      <span className="prices"><span>{money(price)}</span>{compare ? <s>{money(compare)}</s> : null}</span>
    </button>
  );
}
