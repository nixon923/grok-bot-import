import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { Attachments } from './Thread.jsx';
import { Icon, stamp } from './ui.jsx';
import { SupplierBox } from './SupplierBox.jsx';
import './board.css';

// Support → Review all. Every open reply on one page, so 20-50 emails can be checked and sent at once.
//   Needs you      one plain thing to do (answer, fix, read). Never ticked for you.
//   Good to go     checked by Claude/Grok, by the code rules, or by you. Ticked.
//   Do in Inbox    chargebacks, Shopify steps, still writing. Cannot be ticked.
// Tap a row to read the whole story. "Looks good, next" ticks it and opens the next one.
// One Send button at the bottom, with a confirm. The server re-checks every reply before it goes.

const GROUPS = [
  ['you', 'Needs you', 'Each one says what to do. Do it, then tick it.'],
  ['go', 'Good to go', 'Checked and ticked. Untick any you want to hold back.'],
  ['desk', 'Do in the Inbox', 'These need a click in Shopify or are not ready. They cannot be sent from here.'],
];
const CHECKED = { Claude: 'Checked by Claude', Grok: 'Checked by Grok', rules: 'Checked by the rules', you: 'Checked by you' };
const QUICK = [['Shorter', 'Make it shorter.'], ['Warmer', 'Make it warmer and more personal.'], ['More sorry', 'Apologise more sincerely.'], ['Simpler', 'Use simpler words.']];

export function ReviewBoard({ store: storeFilter = '', mock = false, onOpen, onFlash, onSent }) {
  const [board, setBoard] = useState(null);
  const [cards, setCards] = useState([]);
  const [ticked, setTicked] = useState(() => new Set());
  const [openId, setOpenId] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [store, setStore] = useState(storeFilter);
  const [showDesk, setShowDesk] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState(null);
  const choices = useRef(new Map()); // id -> { sig, on }: the person's own ticks survive a reload
  const rowRefs = useRef(new Map());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ limit: '100' });
      if (store) params.set('store', store);
      const body = await api(`/api/cs/board?${params}`);
      setBoard(body);
      setCards(body.cards || []);
      setTicked(new Set((body.cards || []).filter((c) => {
        if (!c.can_tick) return false;
        const mine = choices.current.get(c.id);
        return mine && mine.sig === c.sig ? mine.on : c.ticked;
      }).map((c) => c.id)));
      setError('');
    } catch (err) {
      setError(err.message || 'Could not load the emails.');
    } finally {
      setLoading(false);
    }
  }, [store]);
  useEffect(() => { load(); }, [load]);

  const byId = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const order = cards.filter((c) => c.group !== 'desk' || showDesk);
  const chosen = cards.filter((c) => ticked.has(c.id) && c.can_tick);
  const moneyChosen = chosen.filter((c) => c.money).length;

  function setTick(id, on) {
    const c = byId.get(id);
    if (!c?.can_tick && on) return;
    choices.current.set(id, { sig: c?.sig, on });
    setTicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id); else next.delete(id);
      return next;
    });
    setConfirm(false);
  }

  function tickGroup(group, on) {
    for (const c of cards.filter((x) => x.group === group && x.can_tick)) setTick(c.id, on);
  }

  function openCard(id) {
    setOpenId((cur) => (cur === id ? null : id));
    // Scroll the page only (scrollIntoView can shift the app shell): the opened row sits under the top bar.
    setTimeout(() => {
      const el = rowRefs.current.get(id);
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      if (top < 64 || top > window.innerHeight * 0.45) window.scrollBy({ top: top - 72, behavior: 'smooth' });
    }, 40);
  }

  // "Looks good, next" / "Hold back, next": decide and move on without scrolling around.
  function decideAndNext(id, on) {
    setTick(id, on);
    const list = order.filter((c) => c.group !== 'desk');
    const index = list.findIndex((c) => c.id === id);
    const next = list.slice(index + 1).find((c) => c.can_tick || c.kind === 'ask' || c.kind === 'fix' || c.kind === 'stale');
    if (next) openCard(next.id); else setOpenId(null);
  }

  // Replace one card after an edit, answer or rewrite, in place: rows never jump around.
  const refreshCard = useCallback(async (id, { tick } = {}) => {
    try {
      const body = await api(`/api/cs/board/${id}`);
      const fresh = body.card;
      setCards((list) => list.map((c) => (c.id === id ? { ...fresh, group: c.group } : c)));
      const on = tick === undefined ? undefined : Boolean(tick && fresh.can_tick);
      setTicked((prev) => {
        const next = new Set(prev);
        if (!fresh.can_tick || on === false) next.delete(id);
        else if (on) next.add(id);
        return next;
      });
      if (on !== undefined) choices.current.set(id, { sig: fresh.sig, on });
      return fresh;
    } catch (err) {
      onFlash?.(err.message || 'Could not reload it');
      return null;
    }
  }, [onFlash]);

  function replaceCard(fresh, { tick } = {}) {
    setCards((list) => list.map((c) => (c.id === fresh.id ? { ...fresh, group: c.group } : c)));
    setTicked((prev) => {
      const next = new Set(prev);
      if (tick && fresh.can_tick) next.add(fresh.id); else if (!fresh.can_tick) next.delete(fresh.id);
      return next;
    });
    if (tick !== undefined) choices.current.set(fresh.id, { sig: fresh.sig, on: Boolean(tick && fresh.can_tick) });
  }

  function dropCard(id) {
    setCards((list) => list.filter((c) => c.id !== id));
    setTicked((prev) => { const next = new Set(prev); next.delete(id); return next; });
    if (openId === id) setOpenId(null);
  }

  async function send() {
    const items = chosen.map((c) => ({ ticket_id: c.id, draft_version: c.v, sig: c.sig }));
    if (!items.length) return;
    setSending(true);
    setConfirm(false);
    try {
      const out = await api('/api/cs/board/send', { method: 'POST', body: { items } });
      const names = new Map(cards.map((c) => [c.id, c]));
      setResult({
        sent: out.sent,
        mock: (out.results || []).some((r) => r.mock),
        notSent: (out.results || []).filter((r) => !r.sent).map((r) => ({ ...r, card: names.get(r.ticket_id) })),
      });
      for (const r of out.results || []) choices.current.delete(r.ticket_id);
      setOpenId(null);
      onSent?.(out.sent);
      await load();
    } catch (err) {
      onFlash?.(err.message || 'Sending failed. Nothing was sent.');
    } finally {
      setSending(false);
    }
  }

  const counts = board?.counts || {};
  const stores = board?.stores || [];

  return (
    <div className="rb">
      <div className="rb-head">
        <div className="rb-head-text">
          <h2>Review all</h2>
          <p>{board ? board.summary : 'Loading…'}</p>
        </div>
        <div className="rb-head-actions">
          {stores.length > 1 ? (
            <select aria-label="Store" value={store} onChange={(event) => { setStore(event.target.value); setOpenId(null); }}>
              <option value="">All stores</option>
              {stores.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.name}</option>)}
            </select>
          ) : null}
          <CopyAllSupplier cards={cards} />
          <button type="button" className="sx-btn" disabled={loading || sending} onClick={load}><Icon name="refresh" size={14} /> Reload</button>
        </div>
      </div>

      {result ? (
        <div className={`rb-result ${result.notSent.length ? 'rb-result-mixed' : ''}`} role="status">
          <div className="rb-result-top">
            <Icon name="check" size={18} />
            <b>{result.sent} sent{result.mock ? ' (sample mode, nothing emailed)' : ''}.</b>
            {result.notSent.length ? <span>{result.notSent.length} not sent. They are still in the list below.</span> : <span>All done.</span>}
            <button type="button" className="sx-btn sx-btn-quiet" onClick={() => setResult(null)}>OK</button>
          </div>
          {result.notSent.length ? (
            <ul>
              {result.notSent.map((r) => (
                <li key={r.ticket_id}><b>{r.card?.customer || `#${r.ticket_id}`}</b> {r.card?.order?.number ? <span className="rb-dim">{r.card.order.number}</span> : null} — {r.reason}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {error ? <p className="sx-banner sx-banner-error" role="alert"><b>{error}</b> <button type="button" className="sx-link" onClick={load}>Try again</button></p> : null}
      {board && !cards.length ? (
        <div className="sx-zero"><Icon name="check" size={30} /><b>All caught up</b><span>New emails show up here once a reply is written.</span></div>
      ) : null}

      <div className="rb-groups">
        {GROUPS.map(([group, title, hint]) => {
          const list = cards.filter((c) => c.group === group);
          if (!list.length) return null;
          const tickable = list.filter((c) => c.can_tick);
          const on = tickable.filter((c) => ticked.has(c.id)).length;
          const folded = group === 'desk' && !showDesk;
          return (
            <section key={group} className={`rb-group rb-group-${group}`} aria-label={title}>
              <header className="rb-group-head">
                <h3>{title} <em>{list.length}</em></h3>
                <span className="rb-hint">{hint}</span>
                {group === 'go' && tickable.length > 1 ? (
                  <button type="button" className="sx-link rb-all" onClick={() => tickGroup(group, on < tickable.length)}>{on < tickable.length ? 'Tick all' : 'Untick all'}</button>
                ) : null}
                {group === 'desk' ? <button type="button" className="sx-link rb-all" onClick={() => setShowDesk((v) => !v)}>{folded ? 'Show' : 'Hide'}</button> : null}
              </header>
              {folded ? null : (
                <ul className="rb-rows">
                  {list.map((c) => (
                    <li key={c.id} ref={(el) => { if (el) rowRefs.current.set(c.id, el); else rowRefs.current.delete(c.id); }}>
                      <Card
                        card={c}
                        ticked={ticked.has(c.id)}
                        open={openId === c.id}
                        manyStores={stores.length > 1 && !store}
                        onTick={(value) => setTick(c.id, value)}
                        onToggle={() => openCard(c.id)}
                        onDecide={(value) => decideAndNext(c.id, value)}
                        onReplace={replaceCard}
                        onRefresh={refreshCard}
                        onDrop={dropCard}
                        onOpenInbox={() => onOpen?.(c.id)}
                        onFlash={onFlash}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>

      {cards.length ? (
        <div className={`rb-bar ${confirm ? 'rb-bar-confirm' : ''}`}>
          {confirm ? (
            <>
              <span className="rb-bar-text">
                Email <b>{chosen.length}</b> customer{chosen.length === 1 ? '' : 's'} now?
                {moneyChosen ? <em> {moneyChosen} of them offer money back.</em> : null}
                {mock ? <em> Sample mode: nothing is emailed.</em> : null}
              </span>
              <button type="button" className="sx-btn" onClick={() => setConfirm(false)}>Cancel</button>
              <button type="button" className="sx-primary rb-send" disabled={sending} onClick={send}>Yes, send {chosen.length}</button>
            </>
          ) : (
            <>
              <span className="rb-bar-text">
                <b>{chosen.length}</b> ticked{moneyChosen ? <em> · {moneyChosen} offer money</em> : null}
                {counts.you ? <span className="rb-dim"> · {cards.filter((c) => c.group === 'you' && !ticked.has(c.id)).length} waiting for you</span> : null}
              </span>
              <button type="button" className="sx-primary rb-send" disabled={sending || !chosen.length} onClick={() => setConfirm(true)}>
                <Icon name="send" size={15} /> {sending ? 'Sending…' : `Send ${chosen.length} repl${chosen.length === 1 ? 'y' : 'ies'}`}
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

// One tap: every supplier message on this page, ready to paste into WhatsApp.
function CopyAllSupplier({ cards }) {
  const [done, setDone] = useState(false);
  const texts = cards.map((c) => c.supplier?.text).filter(Boolean);
  if (!texts.length) return null;
  async function copy() {
    try { await navigator.clipboard.writeText(texts.join('\n\n')); setDone(true); setTimeout(() => setDone(false), 1600); } catch { /* ignore */ }
  }
  return (
    <button type="button" className="wa-copy" onClick={copy} title="Copy every supplier message on this page">
      <Icon name={done ? 'check' : 'phone'} size={13} />{done ? 'Copied' : `Supplier messages (${texts.length})`}
    </button>
  );
}

function Card({ card: c, ticked, open, manyStores, onTick, onToggle, onDecide, onReplace, onRefresh, onDrop, onOpenInbox, onFlash }) {
  const red = (c.warnings || []).filter((w) => w.level === 'red');
  const [sentAt, setSentAt] = useState(null);
  async function markSent() {
    try { await api(`/api/cs/tickets/${c.id}/supplier`, { method: 'POST', body: { sent: true } }); setSentAt(new Date().toISOString()); } catch { /* stays */ }
  }
  return (
    <div className={`rb-card rb-kind-${c.kind} ${open ? 'rb-open' : ''} ${ticked ? 'rb-ticked' : ''}`}>
      <div className="rb-row">
        <button type="button" className={`rb-check ${ticked ? 'rb-check-on' : ''}`} disabled={!c.can_tick} role="checkbox" aria-checked={ticked}
          aria-label={c.can_tick ? (ticked ? 'Will be sent. Tap to hold back' : 'Tap to send this one') : 'Cannot be sent from here'}
          title={c.can_tick ? (ticked ? 'Will be sent' : 'Not sending') : 'Cannot be sent from here yet'}
          onClick={() => onTick(!ticked)}>
          {ticked ? <Icon name="check" size={15} /> : !c.can_tick ? <Icon name="lock" size={12} /> : null}
        </button>
        <button type="button" className="rb-main" onClick={onToggle} aria-expanded={open}>
          <span className="rb-who">
            <b>{c.customer}</b>
            {manyStores ? <span className="rb-store">{c.store_name}</span> : null}
            {c.order?.number ? <span className="rb-dim">{c.order.number}</span> : <span className="rb-dim">no order found</span>}
            {c.waited ? <time className={c.late ? 'rb-late' : ''} title="Waiting for a reply">{c.waited}</time> : null}
          </span>
          <span className="rb-headline">{c.headline}</span>
          {c.todo ? <span className="rb-todo">{c.todo}</span> : null}
          <span className="rb-chips">
            {c.money ? <span className="rb-chip rb-chip-money"><Icon name="money" size={12} />{c.money.text}</span> : null}
            {red.map((w) => <span key={w.text} className="rb-chip rb-chip-red"><Icon name="alert" size={12} />{w.text}</span>)}
            {c.checked_by ? <span className="rb-chip rb-chip-ok"><Icon name="check" size={11} />{CHECKED[c.checked_by] || 'Checked'}</span> : null}
          </span>
        </button>
        <Icon name={open ? 'prev' : 'next'} size={14} />
      </div>
      {c.supplier?.text ? <div className="rb-supplier"><SupplierBox text={c.supplier.text} problem={c.supplier.problem} whatsappUrl={c.supplier.whatsapp_url} sentAt={sentAt} onSent={markSent} compact /></div> : null}
      {open ? <Detail card={c} ticked={ticked} onDecide={onDecide} onReplace={onReplace} onRefresh={onRefresh} onDrop={onDrop} onOpenInbox={onOpenInbox} onFlash={onFlash} /> : null}
    </div>
  );
}

function Detail({ card: c, ticked, onDecide, onReplace, onRefresh, onDrop, onOpenInbox, onFlash }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(c.reply?.body || '');
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const [note, setNote] = useState('');
  const [whole, setWhole] = useState(false);
  const [change, setChange] = useState('');
  const [other, setOther] = useState('');
  const [remember, setRemember] = useState(false);
  const [showEn, setShowEn] = useState(false);
  useEffect(() => { if (!editing) setText(c.reply?.body || ''); }, [c.reply?.body, editing]);

  const messages = c.thread?.messages || [];
  const latest = [...messages].reverse().find((m) => m.who === 'them');
  const shown = whole ? messages : latest ? [latest] : messages.slice(-1);
  const amber = (c.warnings || []).filter((w) => w.level === 'amber');
  const red = (c.warnings || []).filter((w) => w.level === 'red');

  async function run(label, fn) {
    setBusy(label);
    setProblem('');
    try { await fn(); } catch (err) { setProblem(err.message || 'That did not work.'); } finally { setBusy(''); }
  }

  const save = () => run('save', async () => {
    const out = await api(`/api/cs/board/${c.id}/edit`, { method: 'POST', body: { draft_version: c.v, body: text } });
    setEditing(false);
    if (out.changed && !out.facts_ok) {
      onReplace(out.card, { tick: false });
      setProblem(`Saved, but it cannot be sent yet: ${(out.problems || []).join('; ')}. Fix it and save again.`);
    } else {
      onReplace(out.card, { tick: true });
      setNote(out.changed ? 'Saved. It is ticked and will be sent.' : 'No change.');
    }
  });

  const answer = (value) => run('answer', async () => {
    const out = await api(`/api/cs/board/${c.id}/answer`, { method: 'POST', body: { answer: value, remember } });
    onReplace(out.card);
    setNote(`Answer saved${out.rule_saved ? ' and remembered for next time' : ''}. Now check the reply matches it.`);
    setChange(`Follow this answer from the owner: ${value}`);
  });

  const rewrite = (instruction) => run('rewrite', async () => {
    const out = await api(`/api/cs/tickets/${c.id}/revise`, { method: 'POST', body: { instruction, current_body: editing ? text : undefined } });
    setEditing(false);
    setChange('');
    if (out.queued) {
      setNote('Claude is rewriting it. Tap Reload in a minute to see the new version.');
      await onRefresh(c.id, { tick: false });
    } else {
      await onRefresh(c.id, { tick: false });
      setNote('Rewritten. Read the new version, then tick it.');
    }
  });

  const redraft = () => run('redraft', async () => {
    await api(`/api/cs/tickets/${c.id}/redraft`, { method: 'POST', body: {} });
    await onRefresh(c.id, { tick: false });
    setNote('New reply written for their latest message. Read it, then tick it.');
  });

  const noReply = () => run('close', async () => {
    await api(`/api/cs/tickets/${c.id}/close`, { method: 'POST', body: {} });
    onFlash?.('Marked done, no reply sent');
    onDrop(c.id);
  });

  return (
    <div className="rb-detail">
      <div className="rb-cols">
        <div className="rb-col">
          <h4>What they said {latest?.at ? <span className="rb-dim">{stamp(latest.at)}</span> : null}</h4>
          {c.thread?.earlier || messages.length > 1 ? (
            <button type="button" className="sx-link rb-more" onClick={() => setWhole((v) => !v)}>
              {whole ? 'Show only the latest' : `Show the whole conversation (${messages.length + (c.thread?.earlier || 0)})`}
            </button>
          ) : null}
          <div className="rb-msgs">
            {shown.map((m) => (
              <div key={m.id} className={`rb-msg rb-msg-${m.who}`}>
                {whole ? <span className="rb-msg-who">{m.who === 'us' ? 'We wrote' : 'They wrote'} · {stamp(m.at)}</span> : null}
                <p>{m.text || '(no text)'}</p>
                {m.en ? <p className="rb-en"><b>In English:</b> {m.en}</p> : null}
                {m.attachments?.length ? <Attachments message={m} onOpen={({ url }) => window.open(url, '_blank', 'noopener')} onFlash={onFlash} /> : null}
              </div>
            ))}
          </div>

          <h4>Their order</h4>
          <ul className="rb-facts">
            {String(c.order?.line || '').split(' · ').filter(Boolean).map((part) => <li key={part}>{part}</li>)}
          </ul>
          <h4>What we decided</h4>
          <p className="rb-decided">{c.decided}</p>
          {red.length || amber.length ? (
            <>
              <h4>Watch out</h4>
              <ul className="rb-warn">
                {[...red, ...amber].map((w) => <li key={w.text} className={`rb-warn-${w.level}`}>{w.text}</li>)}
              </ul>
            </>
          ) : null}
        </div>

        <div className="rb-col">
          {c.question ? (
            <div className="rb-ask">
              <h4>Question for you</h4>
              <p>{c.question.text}</p>
              <div className="rb-options">
                {c.question.options.map((o) => (
                  <button key={o.key} type="button" className="sx-btn rb-option" disabled={Boolean(busy)} onClick={() => answer(`${o.key}) ${o.text}`)}>
                    <b>{o.key}</b> {o.text}
                  </button>
                ))}
              </div>
              <form className="rb-inline" onSubmit={(event) => { event.preventDefault(); if (other.trim()) answer(other.trim()); }}>
                <input value={other} onChange={(event) => setOther(event.target.value)} placeholder={c.question.options.length ? 'Or type your own answer' : 'Type your answer'} />
                <button type="submit" className="sx-btn" disabled={!other.trim() || Boolean(busy)}>Answer</button>
              </form>
              <label className="rb-remember"><input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} /> Remember this for next time</label>
            </div>
          ) : null}

          <h4>Our reply {c.reply ? <span className="rb-dim">version {c.reply.version}</span> : null}</h4>
          {!c.reply ? <p className="rb-dim">No reply written yet.</p> : editing ? (
            <textarea className="rb-edit" value={text} onChange={(event) => setText(event.target.value)} rows={Math.min(22, Math.max(8, text.split('\n').length + 2))} autoFocus />
          ) : (
            <div className="rb-reply">{c.reply.body}</div>
          )}
          {c.reply?.en && !editing ? (
            <>
              <button type="button" className="sx-link rb-more" onClick={() => setShowEn((v) => !v)}>{showEn ? 'Hide English' : 'Show in English'}</button>
              {showEn ? <div className="rb-reply rb-en">{c.reply.en}</div> : null}
            </>
          ) : null}

          {problem ? <p className="rb-problem" role="alert">{problem}</p> : null}
          {note && !problem ? <p className="rb-note">{note}</p> : null}

          <div className="rb-actions">
            {editing ? (
              <>
                <button type="button" className="sx-primary sx-primary-sm" disabled={busy === 'save' || !text.trim()} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
                <button type="button" className="sx-btn" onClick={() => { setEditing(false); setText(c.reply?.body || ''); }}>Cancel</button>
              </>
            ) : c.reply ? (
              <button type="button" className="sx-btn" disabled={Boolean(busy)} onClick={() => { setEditing(true); setNote(''); }}><Icon name="edit" size={13} /> Edit</button>
            ) : null}
            {c.kind === 'stale' ? <button type="button" className="sx-btn" disabled={Boolean(busy)} onClick={redraft}>{busy === 'redraft' ? 'Writing…' : 'Write a new reply'}</button> : null}
            <button type="button" className="sx-btn sx-btn-quiet" disabled={Boolean(busy)} onClick={noReply}>No reply needed</button>
            <button type="button" className="sx-btn sx-btn-quiet" onClick={onOpenInbox}><Icon name="external" size={13} /> Open in Inbox</button>
          </div>

          {c.reply ? (
            <form className="rb-change" onSubmit={(event) => { event.preventDefault(); if (change.trim()) rewrite(change.trim()); }}>
              <span className="rb-change-label"><Icon name="sparkle" size={13} /> Change it for me</span>
              <div className="rb-quick">
                {QUICK.map(([label, instruction]) => <button key={label} type="button" className="sx-btn sx-btn-quiet" disabled={Boolean(busy)} onClick={() => rewrite(instruction)}>{label}</button>)}
              </div>
              <div className="rb-inline">
                <input value={change} onChange={(event) => setChange(event.target.value)} placeholder="Or say what to change, e.g. offer to resend it" />
                <button type="submit" className="sx-btn" disabled={!change.trim() || Boolean(busy)}>{busy === 'rewrite' ? 'Rewriting…' : 'Change'}</button>
              </div>
            </form>
          ) : null}
        </div>
      </div>

      {c.group !== 'desk' ? (
        <div className="rb-next">
          <button type="button" className="sx-btn" onClick={() => onDecide(false)}>Hold back · next</button>
          <button type="button" className="sx-primary sx-primary-sm" disabled={!c.can_tick || editing} onClick={() => onDecide(true)}
            title={c.can_tick ? '' : 'Do the thing it asks first'}>
            <Icon name="check" size={13} /> {ticked ? 'Keep ticked · next' : 'Looks good · next'}
          </button>
        </div>
      ) : null}
    </div>
  );
}
