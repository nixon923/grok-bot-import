import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { Icon } from './ui.jsx';
import './supplier.css';

// The supplier WhatsApp message, ready to paste. One box per order:
//   Copy   puts the whole message on the clipboard
//   Open   opens WhatsApp with it (when the supplier number is set)
//   Sent   ticks it off (it leaves the list)
// compact: just the header line (Review all cards). Used in Review all and Insights; the ticket has its own card (Side.jsx).

export function CopyButton({ text, label = 'Copy', className = 'wa-copy' }) {
  const [done, setDone] = useState(false);
  async function copy(event) {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      setTimeout(() => setDone(false), 1600);
    } catch { setDone(false); }
  }
  return (
    <button type="button" className={`${className}${done ? ' wa-done' : ''}`} onClick={copy}>
      <Icon name={done ? 'check' : 'file'} size={13} />{done ? 'Copied' : label}
    </button>
  );
}

export function SupplierBox({ text, problem, order = '', whatsappUrl = null, sentAt = null, onSent, compact = false }) {
  const [open, setOpen] = useState(!compact);
  if (!text) return null;
  return (
    <div className={`wa-box${sentAt ? ' wa-sent' : ''}`} onClick={(e) => e.stopPropagation()}>
      <div className="wa-head">
        <span className="wa-ic"><Icon name="phone" size={12} /></span>
        <button type="button" className="wa-title" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <b>{order ? `${order} · ` : ''}{problem || 'Supplier'}</b>
          <Icon name={open ? 'prev' : 'next'} size={11} />
        </button>
        <CopyButton text={text} />
        {whatsappUrl ? <a className="wa-btn" href={whatsappUrl} target="_blank" rel="noreferrer" title="Open WhatsApp" onClick={(e) => e.stopPropagation()}><Icon name="external" size={13} /></a> : null}
        {onSent ? (
          <button type="button" className="wa-btn" disabled={Boolean(sentAt)} onClick={onSent} title={sentAt ? 'Sent' : 'Mark as sent'}>
            <Icon name="check" size={13} />{sentAt ? 'Sent' : null}
          </button>
        ) : null}
      </div>
      {open ? <pre className="wa-text">{text}</pre> : null}
    </div>
  );
}

// Every open order's supplier message, newest first, with Copy all.
// fold: a closed folder like a store (Review all).
export function SupplierList({ store = '', title = 'Supplier messages', fold = false }) {
  const [open, setOpen] = useState(!fold);
  const [data, setData] = useState(null);
  const load = useCallback(() => {
    const q = store ? `?store=${encodeURIComponent(store)}` : '';
    api(`/api/cs/desk/supplier-messages${q}`).then(setData).catch(() => setData({ messages: [], all_text: '' }));
  }, [store]);
  useEffect(() => { load(); }, [load]);
  const list = data?.messages || [];
  if (!list.length) return null;
  async function sent(id) {
    try {
      await api(`/api/cs/tickets/${id}/supplier`, { method: 'POST', body: { sent: true } });
      setData((d) => {
        const messages = d.messages.filter((m) => m.ticket_id !== id);
        return { messages, all_text: messages.map((m) => m.text).join('\n\n') };
      });
    } catch { /* keep it in the list */ }
  }
  return (
    <section className={`wa-list ${fold ? 'wa-fold hd-store-box' : ''} ${open ? 'hd-open' : ''}`} aria-label={title}>
      {fold ? (
        <button type="button" className="hd-store-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}><Icon name="next" size={13} /><b>{title}</b><span className="hd-count">{list.length}</span></button>
      ) : null}
      {open ? <div className="wa-list-head">
        <h3><span className="wa-ic"><Icon name="phone" size={12} /></span>{title} <em>{list.length}</em></h3>
        <CopyButton text={data.all_text} label="Copy all" />
      </div> : null}
      {(open ? list : []).map((m) => (
        <SupplierBox key={m.ticket_id} text={m.text} problem={m.problem} order={m.order} whatsappUrl={m.whatsapp_url} onSent={() => sent(m.ticket_id)} compact />
      ))}
    </section>
  );
}
