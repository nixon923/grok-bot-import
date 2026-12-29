import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { Icon } from '../ui.jsx';
import { KitFrame } from './KitHeader.jsx';
import { Btn, CopyBtn, Drawer, Empty, Segments, Toaster, Toggle, toast } from './parts.jsx';
import { previewDoc } from './liquidPreview.js';
import { fillTokens, useBrand, useKitConfig } from './useKit.js';
import './kit.css';

function slug(name) {
  return String(name || 'snippet').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'snippet';
}

function isSection(code) {
  return /\{%-?\s*schema/.test(code);
}

function download(name, code) {
  const ext = isSection(code) ? 'liquid' : /\{%|\{\{/.test(code) ? 'liquid' : 'html';
  const blob = new Blob([code], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${slug(name)}.${ext}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function Thumb({ code }) {
  const doc = useMemo(() => previewDoc(code), [code]);
  return (
    <div className="kit-thumb" aria-hidden="true">
      <iframe title="" sandbox="" srcDoc={doc} tabIndex={-1} loading="lazy" />
    </div>
  );
}

function Editor({ open, snippet, config, tokens, onClose, onSaved, onDeleted }) {
  const [draft, setDraft] = useState(null);
  const [view, setView] = useState('code');
  const [busy, setBusy] = useState(false);
  const area = useRef(null);
  useEffect(() => {
    if (!open) return;
    setDraft(snippet ? { ...snippet } : { name: '', category: 'Other', description: '', code: '' });
    setView(snippet?.id ? 'preview' : 'code');
  }, [open, snippet]);
  if (!draft) return null;
  const dirty = !snippet?.id || ['name', 'category', 'description', 'code'].some((k) => draft[k] !== snippet[k]);
  const set = (k) => (e) => setDraft((d) => ({ ...d, [k]: e.target.value }));
  const insert = (name) => {
    const el = area.current;
    const token = `[[${name}]]`;
    const start = el?.selectionStart ?? draft.code.length;
    const end = el?.selectionEnd ?? draft.code.length;
    setDraft((d) => ({ ...d, code: d.code.slice(0, start) + token + d.code.slice(end) }));
    requestAnimationFrame(() => { if (el) { el.focus(); el.selectionStart = el.selectionEnd = start + token.length; } });
  };
  const save = async () => {
    setBusy(true);
    try {
      const body = { name: draft.name, category: draft.category, description: draft.description, code: draft.code };
      const out = snippet?.id
        ? await api(`/api/kit/snippets/${snippet.id}`, { method: 'PUT', body })
        : await api('/api/kit/snippets', { method: 'POST', body });
      onSaved(out);
      toast('Saved');
    } catch (e) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!window.confirm(`Delete “${snippet.name}”?`)) return;
    try { await api(`/api/kit/snippets/${snippet.id}`, { method: 'DELETE' }); onDeleted(snippet.id); toast('Deleted'); } catch (e) { toast(e.message, 'bad'); }
  };
  const filled = fillTokens(draft.code, tokens);
  return (
    <Drawer
      open={open}
      onClose={onClose}
      wide
      title={snippet?.id ? draft.name || 'Snippet' : 'New snippet'}
      sub={snippet?.id ? draft.category : 'Paste a section, block or HTML'}
      actions={(
        <>
          {snippet?.id ? <Btn icon="trash" aria-label="Delete" title="Delete" onClick={remove} /> : null}
          {draft.code ? <Btn icon="download" aria-label="Download" title="Download file" onClick={() => download(draft.name, filled)} /> : null}
          {draft.code ? <CopyBtn text={() => filled} /> : null}
          {dirty ? <Btn kind="primary" busy={busy} disabled={!draft.name.trim() || !draft.code.trim()} onClick={save}>Save</Btn> : null}
        </>
      )}
    >
      <div className="kit-snip-meta">
        <input className="kit-input grow" placeholder="Name" value={draft.name} onChange={set('name')} autoFocus={!snippet?.id} />
        <select className="kit-input" value={draft.category} onChange={set('category')} aria-label="Category">
          {config.snippet_categories.map((c) => <option key={c}>{c}</option>)}
        </select>
      </div>
      <input className="kit-input full" placeholder="What it is and where it goes (optional)" value={draft.description} onChange={set('description')} />
      <div className="kit-doc-bar">
        <Segments value={view} onChange={setView} options={[['code', 'Code'], ['preview', 'Preview']]} label="View" />
        {view === 'code' ? (
          <div className="kit-tokens inline" aria-label="Insert brand token">
            {config.tokens.slice(0, 8).map(([t, label]) => <button key={t} type="button" title={label} onClick={() => insert(t)}>{`[[${t}]]`}</button>)}
          </div>
        ) : <span className="kit-muted small">Approximate — Shopify renders the real thing</span>}
      </div>
      {view === 'code' ? (
        <textarea ref={area} className="kit-textarea mono tall" value={draft.code} spellCheck={false} placeholder="Paste Liquid or HTML here…" onChange={set('code')} aria-label="Code"
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); if (dirty) save(); } }} />
      ) : (
        <iframe className="kit-paper" title="Preview" sandbox="" srcDoc={previewDoc(filled)} />
      )}
      <p className="kit-foot-note">
        {isSection(draft.code)
          ? 'Section: in Shopify, Edit code → Sections → Add a new section, paste, save. Then add it in the theme editor.'
          : 'Block: paste into a Custom Liquid block, or the page HTML editor.'}
        {' '}<code>[[tokens]]</code> fill in from the selected brand when you copy.
      </p>
    </Drawer>
  );
}

export function SnippetsPage() {
  const config = useKitConfig();
  const kit = useBrand();
  const [snippets, setSnippets] = useState(null);
  const [cat, setCat] = useState('All');
  const [q, setQ] = useState('');
  const [fill, setFill] = useState(() => localStorage.getItem('kit.snip.fill') !== '0');
  const [editing, setEditing] = useState(null);
  const [drop, setDrop] = useState(false);

  const load = useCallback(() => api('/api/kit/snippets').then((out) => setSnippets(out.snippets)).catch((e) => { toast(e.message, 'bad'); setSnippets([]); }), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { localStorage.setItem('kit.snip.fill', fill ? '1' : '0'); }, [fill]);

  const tokens = fill ? kit.state?.tokens : null;
  const counts = useMemo(() => {
    const c = { All: snippets?.length || 0 };
    for (const s of snippets || []) c[s.category] = (c[s.category] || 0) + 1;
    return c;
  }, [snippets]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (snippets || []).filter((s) => (cat === 'All' || s.category === cat) && (!needle || `${s.name} ${s.description} ${s.category}`.toLowerCase().includes(needle)));
  }, [snippets, cat, q]);

  const onDropFiles = async (e) => {
    e.preventDefault();
    setDrop(false);
    const files = [...(e.dataTransfer?.files || [])].filter((f) => /\.(liquid|html?|txt|css|js)$/i.test(f.name));
    if (!files.length) return;
    let made = 0;
    for (const f of files) {
      try {
        const code = await f.text();
        await api('/api/kit/snippets', { method: 'POST', body: { name: f.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' '), category: cat === 'All' ? 'Other' : cat, code } });
        made += 1;
      } catch (err) { toast(`${f.name}: ${err.message}`, 'bad'); }
    }
    if (made) { toast(`${made} added`); load(); }
  };

  const cats = ['All', ...(config?.snippet_categories || [])].filter((c) => c === 'All' || counts[c]);

  return (
    <>
      <KitFrame
        kit={kit}
        config={config}
        optional
        actions={<Btn kind="primary" icon="plus" onClick={() => setEditing({})}>New</Btn>}
      >
        {config ? (
          <div
            className={`kit-library ${drop ? 'dropping' : ''}`}
            onDragOver={(e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); setDrop(true); } }}
            onDragLeave={(e) => { if (e.currentTarget === e.target) setDrop(false); }}
            onDrop={onDropFiles}
          >
            <div className="kit-lib-bar">
              <div className="kit-search">
                <Icon name="search" size={13} />
                <input placeholder="Search snippets" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search snippets" />
              </div>
              <Toggle checked={fill} onChange={setFill} label={`Fill with ${kit.state?.brand?.name || 'brand'}`} />
            </div>
            <div className="kit-cats" role="tablist" aria-label="Category">
              {cats.map((c) => (
                <button key={c} type="button" role="tab" aria-selected={cat === c} className={cat === c ? 'on' : ''} onClick={() => setCat(c)}>
                  {c}<small>{counts[c] || 0}</small>
                </button>
              ))}
            </div>
            {snippets === null ? (
              <div className="kit-snips">{Array.from({ length: 6 }).map((_, i) => <span key={i} className="kit-skel tile" />)}</div>
            ) : shown.length ? (
              <div className="kit-snips">
                {shown.map((s) => {
                  const code = fillTokens(s.code, tokens);
                  return (
                    <article
                      key={s.id}
                      className="kit-snip"
                      draggable
                      onDragStart={(e) => { e.dataTransfer.setData('text/plain', code); e.dataTransfer.effectAllowed = 'copy'; }}
                      onClick={() => setEditing(s)}
                      onKeyDown={(e) => { if (e.key === 'Enter') setEditing(s); }}
                      tabIndex={0}
                      title="Drag into a code editor, or click to open"
                    >
                      <Thumb code={code} />
                      <div className="kit-snip-body">
                        <div className="kit-snip-title">
                          <strong>{s.name}</strong>
                          <span className="kit-tag static">{isSection(s.code) ? 'Section' : 'Block'}</span>
                        </div>
                        {s.description ? <p>{s.description}</p> : null}
                      </div>
                      <div className="kit-snip-actions" onClick={(e) => e.stopPropagation()}>
                        <span className="kit-grip" aria-hidden="true"><Icon name="grip" size={13} /></span>
                        <Btn icon="download" aria-label="Download" title="Download file" onClick={() => download(s.name, code)} />
                        <CopyBtn text={code} kind="soft" />
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <Empty icon="code" title={q ? 'No matches' : 'No snippets here'} action={<Btn icon="plus" onClick={() => setEditing({})}>New snippet</Btn>}>
                {q ? 'Try another word.' : 'Paste one, or drop .liquid files anywhere on this page.'}
              </Empty>
            )}
            <p className="kit-foot-note center">Drop <code>.liquid</code> or <code>.html</code> files here to add them. Drag a card into a code editor to paste it.</p>
            {drop ? <div className="kit-dropzone"><Icon name="upload" size={22} /><span>Drop to add to {cat === 'All' ? 'the library' : cat}</span></div> : null}
          </div>
        ) : null}
        {config ? (
          <Editor
            open={Boolean(editing)}
            snippet={editing?.id ? editing : null}
            config={config}
            tokens={tokens}
            onClose={() => setEditing(null)}
            onSaved={(s) => { setEditing(s); load(); }}
            onDeleted={() => { setEditing(null); load(); }}
          />
        ) : null}
      </KitFrame>
      <Toaster />
    </>
  );
}
