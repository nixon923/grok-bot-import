import { useEffect, useRef, useState } from 'react';
import { api, apiBlob } from '../api.js';
import { Icon, stamp } from './ui.jsx';

// The conversation: the latest email, the full thread one tap away. Notes in amber.
// Every message shows the new part; quoted history folds away. Photos preview inline,
// and "Formatted" shows the email as the customer's mail app rendered it (sandboxed).

// Long quoted history and forwarded footers make a thread unreadable: show the new part, fold the rest.
export function splitQuoted(text) {
  const source = String(text || '');
  const markers = [/\n-{4,}\s*Forwarded message\s*-{2,}/i, /\nBegin forwarded message:/i, /\n\s*On .{6,80}wrote:\s*\n/i, /\n-{2,}\s*Original Message\s*-{2,}/i, /\n_{6,}\s*\n/, /\nFrom: .+\nSent: /i, /\nAm .{6,80}schrieb .{0,80}:\s*\n/i, /\nLe .{6,80}a écrit\s*:\s*\n/i, /\n(?:>.*\n?){3,}$/];
  let cut = -1;
  for (const rx of markers) {
    const m = source.match(rx);
    if (m && (cut < 0 || m.index < cut)) cut = m.index;
  }
  if (cut < 20) return { main: source.trim(), quoted: '' };
  return { main: source.slice(0, cut).trim(), quoted: source.slice(cut).trim() };
}

const isImage = (a) => /^image\//i.test(a.mime_type || '') || /\.(jpe?g|png|gif|webp|heic|bmp)$/i.test(a.filename || '');

// One authenticated object URL per attachment, shared by every view of the ticket.
const blobCache = new Map();
function useBlobUrl(messageId, index, enabled) {
  const key = `${messageId}:${index}`;
  const [state, setState] = useState(() => blobCache.get(key) || null);
  useEffect(() => {
    if (!enabled || blobCache.get(key)) return undefined;
    let live = true;
    apiBlob(`/api/cs/messages/${messageId}/attachments/${index}`)
      .then((blob) => {
        const value = { url: URL.createObjectURL(blob), type: blob.type };
        blobCache.set(key, value);
        if (live) setState(value);
      })
      .catch((err) => { if (live) setState({ error: err.message || 'Could not load' }); });
    return () => { live = false; };
  }, [key, enabled, messageId, index]);
  return state;
}

function ImageAttachment({ message, index, att, onOpen }) {
  const blob = useBlobUrl(message.id, index, true);
  return (
    <button type="button" className="sx-att-img" title={att.filename} onClick={() => blob?.url && onOpen({ url: blob.url, name: att.filename })}>
      {blob?.url ? <img src={blob.url} alt={att.filename} /> : <span className="sx-att-ph">{blob?.error ? <Icon name="alert" /> : <Icon name="image" />}</span>}
    </button>
  );
}

function FileAttachment({ message, index, att, onFlash }) {
  const [busy, setBusy] = useState(false);
  async function open() {
    setBusy(true);
    try {
      const blob = await apiBlob(`/api/cs/messages/${message.id}/attachments/${index}`);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      if (!/pdf|image|text\/plain/i.test(blob.type)) link.download = att.filename || 'attachment';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err) {
      onFlash?.(err.message || 'Could not open the file');
    } finally {
      setBusy(false);
    }
  }
  const kb = att.size ? `${Math.max(1, Math.round(att.size / 1024))} KB` : '';
  return (
    <button type="button" className="sx-att-file" disabled={busy} onClick={open} title="Open">
      <Icon name="file" size={14} /><span>{att.filename || 'file'}</span>{kb ? <em>{kb}</em> : null}
    </button>
  );
}

export function Attachments({ message, onOpen, onFlash }) {
  const list = (message.attachments || []).map((att, index) => ({ att, index }));
  // Inline logos and signature images are noise; real photos are what matter.
  const shown = list.filter(({ att }) => !att.content_id || (att.size || 0) > 30000 || !isImage(att));
  if (!shown.length) return null;
  const images = shown.filter(({ att }) => isImage(att));
  const files = shown.filter(({ att }) => !isImage(att));
  return (
    <div className="sx-atts">
      {images.length ? <div className="sx-att-grid">{images.map(({ att, index }) => <ImageAttachment key={index} message={message} index={index} att={att} onOpen={onOpen} />)}</div> : null}
      {files.map(({ att, index }) => <FileAttachment key={index} message={message} index={index} att={att} onFlash={onFlash} />)}
    </div>
  );
}

// The original email, rendered in a sandboxed frame: no scripts, no forms, links open outside.
function HtmlView({ messageId, onClose }) {
  const [html, setHtml] = useState(null);
  const [error, setError] = useState('');
  const frame = useRef(null);
  useEffect(() => {
    let live = true;
    api(`/api/cs/messages/${messageId}/html`)
      .then((body) => { if (live) setHtml(body.html || ''); })
      .catch((err) => { if (live) setError(err.message || 'Could not load the email.'); });
    return () => { live = false; };
  }, [messageId]);
  function fit() {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    const height = Math.ceil(doc.body.getBoundingClientRect().height) + 28;
    frame.current.style.height = `${Math.min(900, Math.max(60, height))}px`;
  }
  const srcDoc = html ? `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{margin:12px 14px;font:14px/1.5 -apple-system,BlinkMacSystemFont,'Helvetica Neue',Arial,sans-serif;color:#1d1d1f;background:#fff;word-break:break-word}img{max-width:100%;height:auto}table{max-width:100%!important}blockquote{margin:6px 0 6px 8px;padding-left:10px;border-left:2px solid #ddd;color:#555}</style></head><body>${html}</body></html>` : '';
  return (
    <div className="sx-html">
      <div className="sx-html-bar">
        <span><Icon name="eye" size={13} /> As the customer sent it</span>
        <button type="button" className="sx-btn sx-btn-quiet" onClick={onClose}>Plain text</button>
      </div>
      {error ? <p className="sx-dim">{error}</p> : null}
      {html === null && !error ? <p className="sx-dim">Loading…</p> : null}
      {html === '' ? <p className="sx-dim">This email has no formatted version.</p> : null}
      {html ? <iframe ref={frame} title="Formatted email" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={srcDoc} onLoad={fit} /> : null}
    </div>
  );
}

function Bubble({ item, ticket, nonEnglish, showOriginal, isLastIn, onOpen, onFlash }) {
  const [formatted, setFormatted] = useState(false);
  if (item.kind === 'note') {
    return (
      <article className="sx-bub sx-bub-note">
        <p className="sx-bub-head"><Icon name="edit" size={12} /><b>Internal note</b> · {item.n.author || 'desk'} · {stamp(item.at)}</p>
        <pre>{item.n.body}</pre>
      </article>
    );
  }
  const m = item.m;
  const inbound = m.direction === 'in';
  const english = m.translation_en || (isLastIn ? ticket.customer_translation_en : '');
  const useEnglish = nonEnglish && inbound && !showOriginal && english;
  const { main, quoted } = splitQuoted(useEnglish ? english : m.body_text);
  const who = inbound ? (ticket.customer_name || ticket.customer_email || 'Customer') : (m.sent_by || 'You');
  const canFormat = inbound && m.has_html !== false && Boolean(m.gmail_message_id || m.has_html);
  return (
    <div className={`sx-turn sx-turn-${inbound ? 'in' : 'out'}`}>
      <article className={`sx-bub sx-bub-${inbound ? 'in' : 'out'}`}>
        <p className="sx-bub-head">
          <b>{inbound ? who : 'We replied'}</b>
          <span>{stamp(item.at)}</span>
          {useEnglish ? <em>translated</em> : null}
          {canFormat && !formatted ? <button type="button" className="sx-bub-tool" onClick={() => setFormatted(true)} title="Show the email as they sent it"><Icon name="eye" size={12} /> Original</button> : null}
        </p>
        {formatted ? <HtmlView messageId={m.id} onClose={() => setFormatted(false)} /> : <pre>{main || (m.attachments?.length ? '' : '(empty)')}</pre>}
        {quoted && !formatted ? <details className="sx-quoted"><summary>Earlier text</summary><pre>{quoted}</pre></details> : null}
        <Attachments message={m} onOpen={onOpen} onFlash={onFlash} />
      </article>
    </div>
  );
}

export function Thread({ messages, notes, ticket, nonEnglish, onFlash }) {
  const [showOriginal, setShowOriginal] = useState(false);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => { setShowAll(false); }, [ticket?.id]);
  const [lightbox, setLightbox] = useState(null);
  const items = [
    ...(messages || []).map((m) => ({ kind: 'msg', at: m.sent_at || m.created_at, m })),
    ...(notes || []).map((n) => ({ kind: 'note', at: n.created_at, n })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const lastInId = [...(messages || [])].reverse().find((m) => m.direction === 'in')?.id;
  // v7: the latest email only (and any notes after it); the full thread is one tap away.
  const lastMsg = items.map((x) => x.kind).lastIndexOf('msg');
  const visible = showAll || lastMsg <= 0 ? items : items.slice(lastMsg);
  const hidden = items.length - visible.length;
  const inCount = (messages || []).filter((m) => m.direction === 'in').length;
  const outCount = (messages || []).length - inCount;

  useEffect(() => {
    if (!lightbox) return undefined;
    const onKey = (event) => { if (event.key === 'Escape') { event.stopPropagation(); setLightbox(null); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [lightbox]);

  return (
    <section className="dk-thread" aria-label="Conversation">
      <div className="dk-thread-head">
        <span>{showAll || hidden === 0 ? `${inCount} from them · ${outCount} from us` : 'Latest email'}</span>
        {hidden > 0 || showAll ? (
          <button type="button" className="sx-link" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
            <Icon name="list" size={12} />{showAll ? 'Latest only' : `Full thread · ${items.length}`}
          </button>
        ) : null}
        {nonEnglish ? <button type="button" className="sx-link" onClick={() => setShowOriginal((v) => !v)}><Icon name="globe" size={12} /> {showOriginal ? 'English' : 'Original'}</button> : null}
      </div>
      <div className="sx-turns">
        {visible.map((item) => (
          <Bubble key={item.kind === 'note' ? `n${item.n.id}` : `m${item.m.id}`} item={item} ticket={ticket} nonEnglish={nonEnglish} showOriginal={showOriginal}
            isLastIn={item.kind === 'msg' && item.m.id === lastInId} onOpen={setLightbox} onFlash={onFlash} />
        ))}
      </div>
      {lightbox ? (
        <div className="sx-lightbox" role="dialog" aria-label={lightbox.name} onClick={() => setLightbox(null)}>
          <img src={lightbox.url} alt={lightbox.name} onClick={(event) => event.stopPropagation()} />
          <div className="sx-lightbox-bar" onClick={(event) => event.stopPropagation()}>
            <span>{lightbox.name}</span>
            <a className="sx-btn" href={lightbox.url} download={lightbox.name}>Download</a>
            <button type="button" className="sx-btn" onClick={() => setLightbox(null)}>Close</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
