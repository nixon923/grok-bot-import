import { useState } from 'react';
import { Icon } from '../ui.jsx';
import { Btn, Popover, toast } from './parts.jsx';
import { selectBrand, timeAgo } from './useKit.js';

export function CountryPicker({ config, value, onChange, compact = false }) {
  const [open, setOpen] = useState(false);
  const list = config?.countries || [];
  const chosen = list.filter((c) => value.includes(c.code));
  const toggle = (code) => {
    const next = value.includes(code) ? value.filter((c) => c !== code) : [...value, code];
    if (next.length) onChange(next);
  };
  return (
    <div className="kit-anchor">
      <button type="button" className="kit-countries" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)} title="Markets">
        {chosen.slice(0, compact ? 3 : 6).map((c) => <span key={c.code} className="kit-flag" title={c.name}>{c.flag}</span>)}
        {chosen.length > (compact ? 3 : 6) ? <small>+{chosen.length - (compact ? 3 : 6)}</small> : null}
        {!compact ? <span className="kit-countries-label">{chosen.length === 1 ? chosen[0].name : `${chosen.length} markets`}</span> : null}
        <Icon name="chevron-down" size={11} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} className="kit-country-pop">
        <p className="kit-pop-title">Markets <em>Pick one or more</em></p>
        <div className="kit-country-grid">
          {list.map((c) => (
            <button key={c.code} type="button" className={value.includes(c.code) ? 'on' : ''} aria-pressed={value.includes(c.code)} onClick={() => toggle(c.code)}>
              <span className="kit-flag">{c.flag}</span>
              <span>{c.name}</span>
              <small>{c.currency}</small>
            </button>
          ))}
        </div>
      </Popover>
    </div>
  );
}

export function NewBrandForm({ config, onCreate, first = false }) {
  const [name, setName] = useState('');
  const [domain, setDomain] = useState('');
  const [countries, setCountries] = useState(['US']);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      await onCreate({ name, countries, facts: { domain } });
      toast(`${name} created`);
    } catch (error) {
      toast(error.message, 'bad');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className={`kit-newbrand ${first ? 'first' : ''}`} onSubmit={submit}>
      {first ? (
        <div className="kit-newbrand-hero">
          <span className="kit-mark"><Icon name="spark" size={18} /></span>
          <h2>Start a brand</h2>
          <p>Enter the facts once. Every policy page says them the same way, ready for the GMC appeal.</p>
        </div>
      ) : null}
      <div className="kit-newbrand-row">
        <input className="kit-input" autoFocus placeholder="Brand name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Brand name" />
        <input className="kit-input" placeholder="domain.com" value={domain} onChange={(e) => setDomain(e.target.value)} aria-label="Domain" />
        <CountryPicker config={config} value={countries} onChange={setCountries} compact />
        <Btn kind="primary" type="submit" busy={busy} disabled={!name.trim()}>Create</Btn>
      </div>
    </form>
  );
}

/** Brand switcher + markets. Approval and Snippets. */
export function KitHeader({ kit, config, children }) {
  const [menu, setMenu] = useState(false);
  const [adding, setAdding] = useState(false);
  const brand = kit.state?.brand;
  const list = kit.brands || [];
  return (
    <div className="kit-head">
      <div className="kit-anchor">
        <button type="button" className="kit-brand" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
          <span className="kit-brand-mark">{(brand?.name || kit.brands?.find((b) => b.id === kit.id)?.name || '·').slice(0, 1).toUpperCase()}</span>
          <span className="kit-brand-name">{brand?.name || kit.brands?.find((b) => b.id === kit.id)?.name || 'Brand'}</span>
          {brand?.facts?.domain ? <span className="kit-brand-domain">{brand.facts.domain}</span> : null}
          <Icon name="chevron-down" size={11} />
        </button>
        <Popover open={menu} onClose={() => { setMenu(false); setAdding(false); }} className="kit-brand-pop">
          {adding ? (
            <NewBrandForm config={config} onCreate={async (b) => { await kit.create(b); setMenu(false); setAdding(false); }} />
          ) : (
            <>
              <p className="kit-pop-title">Brands</p>
              <div className="kit-menu">
                {list.map((b) => (
                  <button key={b.id} type="button" className={b.id === kit.id ? 'on' : ''} onClick={() => { selectBrand(b.id); setMenu(false); }}>
                    <span className="kit-brand-mark sm">{b.name.slice(0, 1).toUpperCase()}</span>
                    <span>{b.name}</span>
                    <small>{b.domain}</small>
                    {b.id === kit.id ? <Icon name="check" size={12} /> : null}
                  </button>
                ))}
              </div>
              <button type="button" className="kit-menu-add" onClick={() => setAdding(true)}><Icon name="plus" size={12} />New brand</button>
            </>
          )}
        </Popover>
      </div>
      {brand ? <CountryPicker config={config} value={brand.countries} onChange={(countries) => kit.patch({ countries })} /> : null}
      <span className="kit-head-spacer" />
      {children}
    </div>
  );
}

/** Wraps a Store Kit page: loading, first brand, header. */
export function KitFrame({ kit, config, actions, optional = false, children }) {
  if (!config || kit.brands === null) {
    return <div className="kit"><div className="kit-loading"><span className="kit-skel w40" /><span className="kit-skel w70" /><span className="kit-skel w55" /></div></div>;
  }
  if (!kit.brands.length && optional) {
    return <div className="kit"><div className="kit-head"><span className="kit-head-spacer" />{actions}</div>{children}</div>;
  }
  if (!kit.brands.length) {
    return <div className="kit"><NewBrandForm config={config} first onCreate={kit.create} /></div>;
  }
  return (
    <div className="kit">
      <KitHeader kit={kit} config={config}>{actions}</KitHeader>
      {kit.error && !kit.state ? <div className="kit-banner bad">{kit.error}</div> : null}
      {kit.state || optional ? children : <div className="kit-loading"><span className="kit-skel w70" /><span className="kit-skel w55" /></div>}
    </div>
  );
}

/** Studio header: which connected Shopify store, its markets, its catalog. */
export function StoreHeader({ studio, config, markets, onMarkets, onSync, syncing }) {
  const [menu, setMenu] = useState(false);
  const store = studio.store;
  const others = (studio.stores || []).filter((s) => !s.connected);
  return (
    <div className="kit-head">
      <div className="kit-anchor">
        <button type="button" className="kit-brand" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
          <span className="kit-brand-mark shop"><Icon name="store" size={12} /></span>
          <span className="kit-brand-name">{store.name}</span>
          {store.domain ? <span className="kit-brand-domain">{store.domain}</span> : null}
          <Icon name="chevron-down" size={11} />
        </button>
        <Popover open={menu} onClose={() => setMenu(false)} className="kit-brand-pop">
          <p className="kit-pop-title">Shopify stores</p>
          <div className="kit-menu">
            {studio.connected.map((s) => (
              <button key={s.slug} type="button" className={s.slug === store.slug ? 'on' : ''} onClick={() => { studio.select(s.slug); setMenu(false); }}>
                <span className="kit-brand-mark sm shop"><Icon name="store" size={10} /></span>
                <span>{s.name}</span>
                <small>{s.domain}</small>
                {s.slug === store.slug ? <Icon name="check" size={12} /> : null}
              </button>
            ))}
            {others.map((s) => (
              <button key={s.slug} type="button" disabled title="Connect it in Store Settings">
                <span className="kit-brand-mark sm"><Icon name="store" size={10} /></span>
                <span>{s.name}</span>
                <small>Not connected</small>
              </button>
            ))}
          </div>
          <a className="kit-menu-add" href="#settings" onClick={() => setMenu(false)}><Icon name="plus" size={12} />Connect a store</a>
        </Popover>
      </div>
      <CountryPicker config={config} value={markets} onChange={onMarkets} />
      <span className="kit-head-spacer" />
      <span className="kit-catalog">
        {store.products ? `${store.products} products` : 'No products synced'}
        {store.last_sync_at ? <em>{` · synced ${timeAgo(store.last_sync_at)}`}</em> : null}
      </span>
      <Btn icon="sync" busy={syncing} onClick={onSync} title="Pull the latest products from Shopify">Sync</Btn>
    </div>
  );
}
