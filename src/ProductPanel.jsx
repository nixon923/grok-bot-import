import { useEffect, useState } from 'react';
import { snapUpToCharmPrice } from '../server/charmPricing.js';
import { BACKGROUNDS } from '../server/backgrounds.js';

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
  white: '#f5f5f2',
  grey: '#8a8a8e',
  gray: '#8a8a8e',
  charcoal: '#3a3a3e',
  beige: '#d8c8a8',
  camel: '#b5884f',
  red: '#9b2c2c',
  burgundy: '#5e1f2b',
  wine: '#5e1f2b',
  green: '#3f5a3c',
  pink: '#e3b5bd',
  apricot: '#f0b48a',
  coffee: '#5a3e2b',
  gold: '#c9a54a',
  silver: '#b8b8bc',
  ivory: '#f1ecdf',
  purple: '#5b3f7a',
  yellow: '#e2c84a',
  orange: '#d9792f',
};

export function swatchOf(name) {
  const lower = String(name || '').toLowerCase().trim();
  const last = lower.split(/\s+/).pop();
  if (SWATCH[lower]) return SWATCH[lower];
  const compact = lower.replace(/\s+/g, '');
  if (typeof CSS !== 'undefined' && CSS.supports?.('color', compact)) return compact;
  return SWATCH[lower.split(/\s+/)[0]] || SWATCH[last] || '#777';
}

export function ProductPanel({ product, onClose, onPrev, onNext }) {
  const [title, setTitle] = useState(product.title || '');
  const [seo, setSeo] = useState(product.seo_title || '');
  const [price, setPrice] = useState(product.price ?? '');
  const [description, setDescription] = useState(product.description || '');
  const [edit, setEdit] = useState('');
  const [color, setColor] = useState(product.colors?.[0]?.name || product.colors?.[0] || '');
  const [size, setSize] = useState(product.sizes?.[0] || '');
  const [shot, setShot] = useState(0);
  const [cogsInput, setCogsInput] = useState('');
  const [saving, setSaving] = useState(false);
  const priced = Number(price) > 0;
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
    setCogsInput('');
  }, [product.id]);

  useEffect(() => {
    setPrice(product.price ?? '');
  }, [product.price]);

  useEffect(() => {
    function onKey(event) {
      const tag = event.target?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA';
      if (event.key === 'Escape') {
        if (edit) setEdit('');
        else onClose?.();
      }
      if (typing) return;
      if ((event.key === 'a' || event.key === 'A') && product.onApprove && Number(product.price) > 0) product.onApprove();
      if ((event.key === 's' || event.key === 'S') && product.onSkip) product.onSkip();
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
                {product.onRegenerate && String(src).startsWith('/m/') ? (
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
          <span>COGS {product.cogs ? money(product.cogs) : '—'}</span>
          <span>BEROAS {quote.beroas ?? '—'}</span>
          <span>{quote.cogs_pct ?? '—'}% COGS</span>
        </p>
        {product.status_label === 'Draft in Shopify' ? (
          <p className="pdp-state">
            <span className="flag draft">Draft in Shopify</span>
            {product.admin_url ? <a className="quiet-link" href={product.admin_url} target="_blank" rel="noreferrer">Open draft</a> : null}
          </p>
        ) : null}
        {product.needs_cost ? (
          <form
            className="needs-cost"
            onSubmit={(event) => {
              event.preventDefault();
              if (!(Number(cogsInput) > 0) || saving) return;
              setSaving(true);
              Promise.resolve(product.onCost?.(Number(cogsInput))).finally(() => setSaving(false));
            }}
          >
            <span className="flag">Needs cost</span>
            {product.competitor_price ? <span className="hint">Comp {money(product.competitor_price)}</span> : null}
            <input inputMode="decimal" type="number" step="0.01" min="0" placeholder="COGS" aria-label="COGS" value={cogsInput} onChange={(event) => setCogsInput(event.target.value)} />
            <button type="submit" disabled={!(Number(cogsInput) > 0) || saving}>{saving ? '…' : 'Save'}</button>
          </form>
        ) : null}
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
              const hex = item.hex || swatchOf(name);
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
        {product.onVariants ? <VariantPhotos product={product} onShow={(src) => { const at = images.indexOf(src); if (at >= 0) setShot(at); }} /> : null}
        {edit === 'description' ? (
          <textarea value={description} autoFocus rows={6} onChange={(event) => setDescription(event.target.value)} onBlur={() => setEdit('')} />
        ) : (
          <div className="prose" onClick={() => setEdit('description')} dangerouslySetInnerHTML={{ __html: description || '<p></p>' }} />
        )}
        {product.size_chart?.length ? <SizeTable rows={product.size_chart} /> : null}
        {product.onApprove || product.onSkip ? (
          <div className="pdp-actions">
            {product.onApprove ? (
              <button type="button" className="approve" disabled={!priced} title={priced ? '' : 'Needs cost'} onClick={() => product.onApprove()}>{priced ? 'Approve' : 'Needs cost'}</button>
            ) : null}
            {product.onSkip ? <button type="button" className="skip-quiet" onClick={() => product.onSkip()}>Skip</button> : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

const BG_SHORT = { 'studio-white': 'White', 'studio-grey': 'Grey', street: 'Street', indoor: 'Indoor', original: 'Original' };

export function BackgroundPicker({ value, onChange, label = 'Background' }) {
  return (
    <div className="bg-pick" role="radiogroup" aria-label={label}>
      {BACKGROUNDS.map((item) => (
        <button key={item.key} type="button" role="radio" aria-checked={value === item.key} title={item.label} className={`${value === item.key ? 'on' : ''}`} onClick={() => onChange(item.key)}>
          <i className={`bg-dot ${item.key}`} aria-hidden="true" />
          <span>{BG_SHORT[item.key]}</span>
        </button>
      ))}
    </div>
  );
}

// One row per colour: its source photo, what was generated, one Generate.
function VariantPhotos({ product, onShow }) {
  const colors = product.variant_colors?.length ? product.variant_colors : [''];
  const busy = product.variant_busy || [];
  const background = product.background || product.default_background || 'studio-white';
  return (
    <section className="vphotos" aria-label="Variant photos">
      <header>
        <span>Photos</span>
        <button type="button" className="vgen-all" disabled={busy.length > 0} onClick={() => product.onVariants(colors.filter(Boolean), background)}>
          {busy.length ? 'Generating…' : colors.length > 1 ? `Generate all ${colors.length}` : 'Generate'}
        </button>
      </header>
      <BackgroundPicker value={background} onChange={(key) => product.onBackground?.(key)} />
      {product.variant_error ? <p className="vphotos-error">{product.variant_error}</p> : null}
      <ul>
        {colors.map((color) => {
          const source = color ? product.variant_images?.[color] : product.gallery?.[0];
          const made = product.variant_generated?.[color || 'Main'] || [];
          const working = busy.includes(color);
          return (
            <li key={color || 'main'}>
              <span className="vname">
                {color ? <i className="vswatch" style={{ background: swatchOf(color) }} /> : null}
                {color || 'Main'}
              </span>
              <span className="vthumbs">
                {source ? <img src={source} alt="" className="src" referrerPolicy="no-referrer" onClick={() => onShow(source)} /> : null}
                {made.map((src) => <img key={src} src={src} alt="" onClick={() => onShow(src)} />)}
                {working ? <span className="vspin" aria-label="Generating" /> : null}
              </span>
              <button type="button" className="vgen" disabled={working} onClick={() => product.onVariants(color ? [color] : [], background)}>{working ? '…' : made.length ? 'Again' : 'Generate'}</button>
            </li>
          );
        })}
      </ul>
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
  if (!(sale > 0) || !(cost > 0)) return { beroas: null, cogs_pct: null };
  const gross = sale + Number(shipping || 0);
  const fees = gross * 0.029 + 0.3;
  const net = gross - fees;
  const profit = net - cost;
  return {
    beroas: profit > 0 ? Math.round((net / profit) * 100) / 100 : null,
    cogs_pct: gross > 0 ? Math.round((cost / gross) * 1000) / 10 : null,
  };
}

export function Tile({ title, price, compare: rawCompare, image, onClick, note, selected = null }) {
  const compare = Number(rawCompare) > Number(price || 0) ? rawCompare : null;
  return (
    <button type="button" className={`pcard ${selected ? 'picked' : ''}`} onClick={onClick} aria-pressed={selected == null ? undefined : selected}>
      <span className="frame">{image ? <img src={image} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" /> : <span className="ph" />}{selected != null ? <span className={`spy2-check ${selected ? 'on' : ''}`} aria-hidden="true">{selected ? '✓' : ''}</span> : null}</span>
      <span className="meta"><span>{title}</span></span>
      <span className="prices">{note && !(Number(price) > 0) ? <span className="note">{note}</span> : <span>{money(price)}</span>}{compare ? <s>{money(compare)}</s> : null}{note && Number(price) > 0 ? <span className="note">{note}</span> : null}</span>
    </button>
  );
}
