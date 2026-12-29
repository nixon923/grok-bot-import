import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Btn, Drawer, toast } from './parts.jsx';

let cache = null;
const subs = new Set();

export async function loadPrompts(force = false) {
  if (cache && !force) return cache;
  const out = await api('/api/kit/prompts');
  cache = Object.fromEntries(out.prompts.map((p) => [p.id, p]));
  for (const fn of subs) fn(cache);
  return cache;
}

/** Map of prompt id → { edited } so cards can show an "edited" mark. */
export function usePromptIndex() {
  const [index, setIndex] = useState(cache);
  useEffect(() => {
    subs.add(setIndex);
    loadPrompts().then(setIndex).catch(() => {});
    return () => subs.delete(setIndex);
  }, []);
  return index || {};
}

const HELP = {
  brand: 'Brand name',
  domain: 'Domain',
  countries: 'Markets, in words',
  niche: 'What the store sells',
  audience: 'Who it sells to',
  tone: 'Voice',
  story: 'Story notes',
  products: 'Hero products list',
  season: 'Season name',
  note: 'Note from the run',
  today: "Today's date",
  dealing_with: '"Who you\u2019re dealing with" block',
  spelling: 'US or British English',
  product: 'The picked product',
  person: 'Model description',
  setting: 'Market setting (per country)',
  season_look: 'Season mood',
};

export function PromptSheet({ open, id, title, placeholders = [], onClose }) {
  const [item, setItem] = useState(null);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const area = useRef(null);

  useEffect(() => {
    if (!open || !id) return;
    setItem(null);
    loadPrompts(true).then((all) => {
      const p = all[id];
      setItem(p || null);
      setBody(p?.body || '');
    }).catch((e) => toast(e.message, 'bad'));
  }, [open, id]);

  const dirty = item && body !== item.body;

  const insert = (name) => {
    const el = area.current;
    const token = `{{${name}}}`;
    if (!el) { setBody((b) => `${b}${token}`); return; }
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const next = body.slice(0, start) + token + body.slice(end);
    setBody(next);
    requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = start + token.length; });
  };

  const save = async (value = body) => {
    setBusy(true);
    try {
      const out = await api(`/api/kit/prompts/${encodeURIComponent(id)}`, { method: 'PUT', body: { body: value } });
      setItem((p) => ({ ...p, body: out.body, edited: out.edited }));
      setBody(out.body);
      await loadPrompts(true);
      toast(out.edited ? 'Prompt saved' : 'Back to default');
    } catch (e) {
      toast(e.message, 'bad');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={title || item?.title || 'Prompt'}
      sub={item ? (item.edited ? 'Edited' : 'Default') : ''}
      actions={(
        <>
          {item?.edited ? <Btn onClick={() => save('')} disabled={busy}>Reset</Btn> : null}
          <Btn kind="primary" onClick={() => save()} busy={busy} disabled={!dirty}>Save</Btn>
        </>
      )}
    >
      {item ? (
        <div className="kit-prompt">
          {placeholders.length ? (
            <div className="kit-tokens" aria-label="Insert placeholder">
              {placeholders.map((p) => (
                <button key={p} type="button" title={HELP[p] || p} onClick={() => insert(p)}>{`{{${p}}}`}</button>
              ))}
            </div>
          ) : null}
          <textarea
            ref={area}
            className="kit-textarea mono"
            value={body}
            spellCheck={false}
            onChange={(e) => setBody(e.target.value)}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); if (dirty) save(); } }}
            aria-label="Prompt"
          />
          <p className="kit-foot-note">Placeholders fill in from the brand. {id === 'rules' ? 'House rules go with every page.' : 'House rules and the facts block are added automatically.'} <kbd>⌘S</kbd> saves.</p>
        </div>
      ) : <div className="kit-loading"><span className="kit-skel w70" /><span className="kit-skel w55" /></div>}
    </Drawer>
  );
}
