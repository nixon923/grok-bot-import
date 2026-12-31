import { useEffect, useRef, useState } from 'react';
import { api, apiBlob } from '../api.js';
import { Icon, stamp } from './ui.jsx';

// The conversation, newest first. Earlier messages are one tap away, each in its own box: theirs
// on the left, ours set in on the right.
// Quoted history folds away, photos preview inline, and the eye shows the email exactly
// as the customer's mail app rendered it (sandboxed).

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

// "3 days", "5 hours": how long between two messages.
function gap(a, b) {
  const ms = Math.abs(Date.parse(a) - Date.parse(b));
  const h = Math.round(ms / 3600000);
  if (!Number.isFinite(ms) || h < 1) return '';
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'}`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'}`;
}

const LONG = 520;

// One message, one box. Theirs on the left, ours set in on the right.
function Message({ item, ticket, nonEnglish, showOriginal, isLastIn, older, onOpen, onFlash }) {
  const [formatted, setFormatted] = useState(false);
  const [whole, setWhole] = useState(false);
  if (item.kind === 'note') {
    return (
      <article className="hd-msg hd-msg-note">
        <header><b>Note</b><time>{stamp(item.at)}</time></header>
        <pre>{item.n.body}</pre>
      </article>
    );
  }
  const m = item.m;
  const inbound = m.direction === 'in';
  const english = m.translation_en || (isLastIn ? ticket.customer_translation_en : '');
  const useEnglish = nonEnglish && inbound && !showOriginal && english;
  const { main, quoted } = splitQuoted(useEnglish ? english : m.body_text);
  const canFormat = inbound && m.has_html !== false && Boolean(m.gmail_message_id || m.has_html);
  const cut = older && !whole && !formatted && main.length > LONG;
  return (
    <article className={`hd-msg hd-msg-${inbound ? 'in' : 'out'}`}>
      <header>
        <b>{inbound ? (ticket.customer_name || ticket.customer_email || 'Customer') : 'Us'}</b>
        <time>{stamp(item.at)}</time>
        {m.times ? <small>Sent {m.times} times</small> : null}
        {canFormat && !formatted ? <button type="button" className="hd-ghost" onClick={() => setFormatted(true)} title="See the email as they sent it" aria-label="See the email as they sent it"><Icon name="eye" size={14} /></button> : null}
      </header>
      {m.other_subject ? <p className="hd-other">Other email: {m.other_subject}</p> : null}
      {formatted ? <HtmlView messageId={m.id} onClose={() => setFormatted(false)} /> : <pre className={cut ? 'hd-cut' : ''}>{main || (m.attachments?.length ? '' : '(empty)')}</pre>}
      {cut ? <button type="button" className="hd-ghost hd-whole" onClick={() => setWhole(true)}>Read all</button> : null}
      {quoted && !formatted && !cut ? <details className="sx-quoted"><summary aria-label="Show quoted text" title="Quoted text">•••</summary><pre>{quoted}</pre></details> : null}
      <Attachments message={m} onOpen={onOpen} onFlash={onFlash} />
    </article>
  );
}

// Newest first. Closed: everything since their last message. Open: the whole story, one box per
// message, with the time that passed between them.
export function Thread({ messages, notes, ticket, nonEnglish, onFlash }) {
  const [showOriginal, setShowOriginal] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [lightbox, setLightbox] = useState(null);
  useEffect(() => { setShowAll(false); }, [ticket?.id]);
  const items = [
    ...(messages || []).map((m) => ({ kind: 'msg', at: m.sent_at || m.created_at, m })),
    ...(notes || []).map((n) => ({ kind: 'note', at: n.created_at, n })),
  ].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const lastIn = items.findIndex((x) => x.kind === 'msg' && x.m.direction === 'in');
  const lastInId = lastIn >= 0 ? items[lastIn].m.id : null;
  const visible = showAll ? items : items.slice(0, Math.max(1, lastIn + 1));
  const hidden = items.length - visible.length;

  useEffect(() => {
    if (!lightbox) return undefined;
    const onKey = (event) => { if (event.key === 'Escape') { event.stopPropagation(); setLightbox(null); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [lightbox]);

  return (
    <section className="hd-thread" aria-label="Conversation">
      {visible.map((item, i) => (
        <div className="hd-link" key={item.kind === 'note' ? `n${item.n.id}` : `m${item.m.id}`}>
          {i > 0 ? <span className="hd-gap"><span className="hd-dots" aria-hidden="true"><i /><i /><i /></span><small>{gap(visible[i - 1].at, item.at)}</small></span> : null}
          <Message item={item} ticket={ticket} nonEnglish={nonEnglish} showOriginal={showOriginal}
            older={i > 0} isLastIn={item.kind === 'msg' && item.m.id === lastInId} onOpen={setLightbox} onFlash={onFlash} />
        </div>
      ))}
      {hidden > 0 || showAll || nonEnglish ? (
        <div className="hd-thread-foot">
          {hidden > 0 || showAll ? (
            <button type="button" className="hd-ghost hd-earlier" aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>
              <span className="hd-dots" aria-hidden="true"><i /><i /><i /></span>{showAll ? 'Hide earlier' : `${hidden} earlier`}
            </button>
          ) : null}
          {nonEnglish ? <button type="button" className="hd-ghost" onClick={() => setShowOriginal((v) => !v)}><Icon name="globe" size={13} />{showOriginal ? 'English' : 'Original'}</button> : null}
        </div>
      ) : null}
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
