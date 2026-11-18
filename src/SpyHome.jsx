import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner, Button } from './ui.jsx';

const FLAGS = { US: '🇺🇸', GB: '🇬🇧', UK: '🇬🇧', DE: '🇩🇪', AU: '🇦🇺', NL: '🇳🇱', CH: '🇨🇭', CA: '🇨🇦', FR: '🇫🇷' };

export function SpyHome({ route = [] }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [q, setQ] = useState('');
  const [country, setCountry] = useState('');
  const folderId = route[1] === 'folder' ? Number(route[2]) : 0;

  async function load() {
    setData(await api('/api/spy/home'));
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, []);

  const folders = data?.folders || [];
  const needle = q.trim().toLowerCase();
  const stores = (data?.stores || []).filter((store) => store.cohort !== 'own' && (!needle || `${store.name} ${store.domain}`.toLowerCase().includes(needle)) && (!country || store.market === country));
  const current = folders.find((folder) => folder.id === folderId) || null;
  const crumbs = [];
  if (current?.parent_id) {
    const parent = folders.find((folder) => folder.id === current.parent_id);
    if (parent) crumbs.push(parent);
  }
  if (current) crumbs.push(current);

  const waiting = stores.filter((store) => !store.folder_id && !store.product_count).length;
  const sections = needle
    ? [{ key: 'search', title: 'Results', href: '', tiles: stores.map(storeTile) }]
    : current
    ? [sectionFor(current, folders, stores)]
    : [
      ...folders.filter((folder) => !folder.parent_id).map((folder) => sectionFor(folder, folders, stores)),
      unsortedSection(stores),
    ].filter((section) => section.tiles.length);

  return (
    <div className="hub-page">
      <div className="command spy-command">
        <div className="hud spy-home-hud">
          <p className="count">{stores.length}<span>stores</span></p>
          {crumbs.length ? (
            <nav className="crumb-row" aria-label="Category">
              <a href="#spy">All</a>
              {crumbs.map((crumb) => (
                <span key={crumb.id}><span aria-hidden="true">›</span><a href={`#spy/folder/${crumb.id}`}>{crumb.name}</a></span>
              ))}
            </nav>
          ) : null}
          <input className="spy-search" type="search" placeholder="Search stores" aria-label="Search stores" value={q} onChange={(event) => setQ(event.target.value)} />
          <div className="spy-country-chips">
            <button type="button" className={`ui-chip ${!country ? 'on' : ''}`} onClick={() => setCountry('')}>All</button>
            {Object.entries(FLAGS).filter(([code]) => (data?.stores || []).some((s) => s.market === code)).map(([code, flag]) => (
              <button key={code} type="button" className={`ui-chip ${country === code ? 'on' : ''}`} onClick={() => setCountry(country === code ? '' : code)}>{flag} {code}</button>
            ))}
          </div>
          <a className="ui-chip" href="#spy/new">New this week</a>
          <Button kind="ghost" onClick={() => setEditing((value) => !value)}>{editing ? 'Done' : 'Edit'}</Button>
          {editing ? <button type="button" className="ui-btn ghost icon-only" aria-label="Create folder" onClick={() => setCreating((value) => !value)}>+</button> : null}
          {editing ? <a className="ui-chip" href="#spy/manage">Manage stores</a> : null}
        </div>
        {creating ? (
          <form className="sheet-row" onSubmit={async (event) => {
            event.preventDefault();
            await api('/api/spy/folders', { method: 'POST', body: { name, parent_id: current?.id || null } });
            setName('');
            setCreating(false);
            await load();
          }}>
            <input aria-label="Folder name" value={name} placeholder="Folder name" onChange={(event) => setName(event.target.value)} />
            <Button type="submit">Create</Button>
          </form>
        ) : null}
      </div>
      <Banner>{error}</Banner>
      {waiting && !current ? <p className="spy-waiting">{waiting} not crawled yet</p> : null}
      {sections.map((section) => (
        <section key={section.key} className="folder-block">
          <header className="section-head">
            {editing && section.folder ? <Rename folder={section.folder} onRename={rename} /> : <h2>{section.title}</h2>}
            {section.href ? <a className="view-all" href={section.href}>View all ›</a> : null}
          </header>
          <div className="collection-grid">
            {section.tiles.map((tile) => (
              <a key={tile.key} className="collection-tile" href={tile.href} onClick={(event) => { if (editing && tile.store) event.preventDefault(); }}>
                <Mosaic images={tile.images} />
                <strong>{tile.name}</strong>
                <span className="tile-meta">{tile.count.toLocaleString()} products{tile.fresh ? <em> · +{tile.fresh} new</em> : null}{tile.flag ? ` ${tile.flag}` : ''}</span>
                {editing && tile.store ? (
                  <select aria-label="Move store" value={tile.store.folder_id || ''} onClick={(event) => event.preventDefault()} onChange={(event) => move(tile.store.id, event.target.value ? Number(event.target.value) : null)}>
                    <option value="">Unsorted</option>
                    {folders.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                ) : null}
              </a>
            ))}
          </div>
        </section>
      ))}
    </div>
  );

  async function move(storeId, next) {
    await api(`/api/spy/stores/${storeId}/folder`, { method: 'POST', body: { folder_id: next } });
    await load();
  }

  async function rename(folder, next) {
    await api(`/api/spy/folders/${folder.id}`, { method: 'PATCH', body: { name: next } });
    await load();
  }
}

function sectionFor(folder, folders, stores) {
  const childIds = new Set(folders.filter((item) => item.parent_id === folder.id).map((item) => item.id));
  const members = stores.filter((store) => store.folder_id === folder.id || childIds.has(store.folder_id));
  return { key: `f-${folder.id}`, title: folder.name, folder, href: `#spy/folder/${folder.id}`, tiles: members.map(storeTile) };
}

function unsortedSection(stores) {
  return {
    key: 'unsorted',
    title: 'Unsorted',
    href: '',
    tiles: stores.filter((store) => !store.folder_id && store.product_count).map(storeTile),
  };
}

function storeTile(store) {
  return {
    key: `store-${store.id}`,
    name: store.name || store.domain,
    href: `#spy/store/${store.id}`,
    images: store.images || [],
    count: store.product_count || 0,
    fresh: store.new_week || 0,
    flag: flag(store.market),
    store,
  };
}

function flag(market) {
  const code = String(market || '').split('/')[0].trim().toUpperCase();
  return FLAGS[code] || '';
}

function Mosaic({ images }) {
  const pics = (images || []).filter(Boolean).slice(0, 4);
  if (pics.length <= 1) {
    return (
      <span className="mosaic hero">
        <Shot src={pics[0]} />
      </span>
    );
  }
  return (
    <span className="mosaic">
      {[0, 1, 2, 3].map((index) => <Shot key={index} src={pics[index]} />)}
    </span>
  );
}

function Shot({ src }) {
  const [failed, setFailed] = useState('');
  if (!src || failed === src) return <span className="ph" />;
  return <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(src)} />;
}

function Rename({ folder, onRename }) {
  const [draft, setDraft] = useState(folder.name);
  return (
    <input value={draft} aria-label="Rename folder" onChange={(event) => setDraft(event.target.value)} onBlur={() => draft && draft !== folder.name && onRename(folder, draft)} />
  );
}
