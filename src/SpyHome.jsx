import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner, Button } from './ui.jsx';

export function SpyHome() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');

  async function load() {
    setData(await api('/api/spy/home'));
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, []);

  const folders = data?.folders || [];
  const stores = data?.stores || [];
  const competitors = stores.filter((store) => store.cohort !== 'own');
  const mine = stores.filter((store) => store.cohort === 'own');
  const tally = new Map();
  for (const store of competitors) tally.set(store.suggested_category, (tally.get(store.suggested_category) || 0) + 1);
  const top = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'MISC';
  const sub = top === 'WOMEN' || top === 'MEN' ? 'CLOTHING' : 'ALL';

  return (
    <div className="hub-page">
      <div className="command">
        <div className="hud">
          <p className="count">{competitors.length}<span>stores</span></p>
          <a className="send" href="#spy/new">All new this week</a>
          <Button kind="ghost" onClick={() => setEditing((value) => !value)}>{editing ? 'Done' : 'Edit structure'}</Button>
        </div>
        {editing ? (
          <form className="sheet-row" onSubmit={async (event) => {
            event.preventDefault();
            await api('/api/spy/folders', { method: 'POST', body: { name } });
            setName('');
            await load();
          }}>
            <input aria-label="Folder name" value={name} placeholder="Create folder" onChange={(event) => setName(event.target.value)} />
            <Button type="submit">Create</Button>
          </form>
        ) : null}
      </div>
      <Banner>{error}</Banner>
      <p className="crumb">{top} <span>/</span> {sub}</p>
      <FolderBlock title="Mine" stores={mine} editing={editing} folders={folders} onMove={move} />
      {folders.map((folder) => (
        <FolderBlock key={folder.id} title={folder.name} folder={folder} stores={competitors.filter((store) => store.folder_id === folder.id)} editing={editing} folders={folders} onMove={move} onRename={rename} />
      ))}
      <FolderBlock title="Unsorted" stores={competitors.filter((store) => !store.folder_id)} editing={editing} folders={folders} onMove={move} />
    </div>
  );

  async function move(storeId, folderId) {
    await api(`/api/spy/stores/${storeId}/folder`, { method: 'POST', body: { folder_id: folderId } });
    await load();
  }

  async function rename(folder, next) {
    await api(`/api/spy/folders/${folder.id}`, { method: 'PATCH', body: { name: next } });
    await load();
  }
}

function FolderBlock({ title, stores, editing, folders, folder, onMove, onRename }) {
  const [draft, setDraft] = useState(title);
  if (!stores.length && !folder) return null;
  return (
    <section className="folder-block">
      <header>
        {editing && folder ? (
          <input value={draft} aria-label="Rename folder" onChange={(event) => setDraft(event.target.value)} onBlur={() => draft && draft !== title && onRename(folder, draft)} />
        ) : <h2>{title}</h2>}
      </header>
      <div className="store-tiles">
        {stores.map((store) => (
          <a key={store.id} className="store-tile" href={`#spy/store/${store.id}`}>
            <img src={store.favicon} alt="" width="28" height="28" />
            <strong>{store.name || store.domain}</strong>
            <span>{store.market || '—'} · {store.product_count} · +{store.new_week}</span>
            <small>{store.suggested_category}{store.last_fetch_at ? ` · ${String(store.last_fetch_at).slice(0, 10)}` : ''}</small>
            {editing ? (
              <select aria-label="Move store" value={store.folder_id || ''} onClick={(event) => event.preventDefault()} onChange={(event) => onMove(store.id, event.target.value ? Number(event.target.value) : null)}>
                <option value="">Unsorted</option>
                {folders.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            ) : null}
          </a>
        ))}
      </div>
    </section>
  );
}
