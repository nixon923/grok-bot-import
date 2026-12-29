import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { Icon } from '../ui.jsx';
import { KitFrame } from './KitHeader.jsx';
import { Btn, CopyBtn, Dot, Drawer, Empty, Field, Segments, Toaster, Toggle, toast } from './parts.jsx';
import { PromptSheet, usePromptIndex } from './PromptSheet.jsx';
import { ProductPicker } from './ProductPicker.jsx';
import { timeAgo, useBrand, useKitConfig } from './useKit.js';
import './kit.css';

const CLAUDE_ASK = 'Write my pending Store Kit pages (MOAR Desk: kit_list_pending → kit_get_task → kit_submit).';

const SOURCE = { 'claude-session': 'Claude', 'claude-api': 'Claude API', manual: 'Edited' };

function statusText(doc) {
  if (!doc || doc.status === 'empty') return 'Not written';
  if (doc.status === 'queued') return 'Waiting for Claude';
  if (doc.status === 'writing') return 'Claude is writing…';
  if (doc.status === 'failed') return doc.error || 'Failed';
  return `${SOURCE[doc.source] || 'Written'} · ${timeAgo(doc.updated_at)}`;
}

function dotFor(doc, issues) {
  if (!doc || doc.status === 'empty') return 'idle';
  if (doc.status === 'queued' || doc.status === 'writing') return 'busy';
  if (doc.status === 'failed') return 'bad';
  if (issues.some((i) => i.severity === 'must')) return 'bad';
  if (issues.some((i) => i.severity === 'should')) return 'warn';
  return 'good';
}

/* ───────────────────────── Facts ───────────────────────── */

function FactInput({ facts, name, onSave, placeholder, type = 'text', multiline = false }) {
  const [value, setValue] = useState(facts[name] ?? '');
  const ref = useRef(null);
  // A save elsewhere refreshes facts; never overwrite a field being typed in.
  useEffect(() => { if (document.activeElement !== ref.current) setValue(facts[name] ?? ''); }, [facts, name]);
  const commit = () => {
    const next = type === 'number' ? Number(value) : value;
    if (String(next) !== String(facts[name] ?? '')) onSave({ [name]: next });
  };
  const props = {
    className: `kit-input ${multiline ? 'kit-textarea short' : ''}`,
    value,
    placeholder,
    onChange: (e) => setValue(e.target.value),
    onBlur: commit,
    onKeyDown: (e) => { if (!multiline && e.key === 'Enter') e.currentTarget.blur(); },
  };
  return multiline ? <textarea ref={ref} rows={4} {...props} /> : <input ref={ref} type={type} {...props} />;
}

function Choice({ value, options, onChange }) {
  return (
    <div className="kit-choice" role="radiogroup">
      {options.map(([id, label]) => (
        <button key={id} type="button" role="radio" aria-checked={value === id} className={value === id ? 'on' : ''} onClick={() => onChange(id)}>{label}</button>
      ))}
    </div>
  );
}

const ADDRESS = [
  ['street', 'Street address', 'street'],
  ['street2', 'Suite, unit (optional)', 'street2'],
  ['city', 'City', 'city'],
  ['region', 'State / province', 'region'],
  ['postcode', 'ZIP / postcode', 'postcode'],
  ['country', 'Country', 'country'],
];

/** One address, in parts. Saves the whole address when a part changes. */
function AddressFields({ value, legacy, onSave }) {
  const initial = () => (value && Object.keys(value).length ? value : legacy ? { street: legacy } : {});
  const [a, setA] = useState(initial);
  const box = useRef(null);
  useEffect(() => { if (!box.current?.contains(document.activeElement)) setA(initial()); }, [value, legacy]); // eslint-disable-line react-hooks/exhaustive-deps
  // Save once focus leaves the whole address, not on every part.
  const commit = (e) => {
    if (box.current?.contains(e.relatedTarget)) return;
    const before = initial();
    if (ADDRESS.some(([k]) => String(a[k] || '').trim() !== String(before[k] || '').trim())) onSave(a);
  };
  return (
    <div className="kit-addr" ref={box}>
      {ADDRESS.map(([key, placeholder, cls]) => (
        <input
          key={key}
          className={`kit-input ${cls}`}
          aria-label={placeholder}
          placeholder={placeholder}
          value={a[key] || ''}
          onChange={(e) => setA((x) => ({ ...x, [key]: e.target.value }))}
          onBlur={commit}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        />
      ))}
    </div>
  );
}

function FactsTab({ kit, config }) {
  const { brand, facts_lines: lines, missing } = kit.state;
  const f = brand.facts;
  const [saving, setSaving] = useState('');
  const [picker, setPicker] = useState(false);
  const save = async (patch) => {
    setSaving('Saving…');
    try {
      await kit.patch({ facts: patch });
      setSaving('Saved');
      setTimeout(() => setSaving(''), 1200);
    } catch (e) {
      setSaving('');
      toast(e.message, 'bad');
    }
  };
  const missingKeys = new Set(missing.map((m) => m.key));
  const need = (key) => (missingKeys.has(key) ? 'need' : '');
  const I = (name, placeholder, extra = {}) => <FactInput facts={f} name={name} onSave={save} placeholder={placeholder} {...extra} />;

  return (
    <div className="kit-facts">
      <div className="kit-facts-form">
        <section className="kit-card">
          <header className="kit-card-head"><h3>Store</h3><span className="kit-save">{saving}</span></header>
          <div className="kit-grid3">
            <Field label="Brand name"><input className="kit-input" defaultValue={brand.name} onBlur={(e) => e.target.value.trim() && e.target.value !== brand.name && kit.patch({ name: e.target.value })} /></Field>
            <Field label="Domain" hint={need('domain') && 'needed'}>{I('domain', 'adlerbay.com')}</Field>
            <Field label="Shopify store">
              <select className="kit-input" value={brand.store_slug} onChange={(e) => kit.patch({ store_slug: e.target.value })}>
                <option value="">Not connected</option>
                {(config.stores || []).map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
              </select>
            </Field>
          </div>
        </section>

        <section className="kit-card">
          <header className="kit-card-head">
            <h3>Business identity</h3>
            <span className="kit-muted">must match Merchant Center, your footer and every policy</span>
          </header>
          <div className="kit-grid3">
            <Field label="Legal business name" hint={need('entity_name') && 'needed'}>{I('entity_name', 'Adler Bay LLC')}</Field>
            <Field label="Registered in">{I('registered_in', 'Wyoming, USA')}</Field>
            <Field label="Registration no.">{I('reg_number', 'Optional')}</Field>
          </div>

          <div className="kit-addr-block">
            <span className="kit-label">Registered business address{need('registered_address') ? <em>needed</em> : null}</span>
            <AddressFields value={f.registered} legacy={f.registered_address} onSave={(a) => save({ registered: a })} />
            <Toggle checked={f.address_is_mailbox} onChange={(v) => save({ address_is_mailbox: v })} label="This is a virtual mailbox or registered agent" />
          </div>

          <div className="kit-addr-block">
            <span className="kit-label">Returns address <span className="kit-quiet">returns only</span>{need('returns_address') ? <em>needed</em> : null}</span>
            <Toggle checked={f.returns_same} onChange={(v) => save({ returns_same: v })} label="Same as registered address" />
            {!f.returns_same ? <AddressFields value={f.returns} legacy={f.returns_address} onSave={(a) => save({ returns: a })} /> : null}
          </div>

          <div className="kit-grid2">
            <Field label="Based in" hint={need('city_country') && 'needed'}>
              {I('city_country', f.registered?.city && f.registered?.country ? `${f.registered.city}, ${f.registered.country}` : 'Toronto, Canada')}
            </Field>
          </div>
        </section>

        <section className="kit-card">
          <header className="kit-card-head"><h3>Customer service</h3></header>
          <div className="kit-grid2">
            <Field label="Support email" hint={need('email') && 'needed'}>{I('email', 'hello@yourdomain.com')}</Field>
            <Field label="Phone" hint={need('phone') && 'needed'}>{I('phone', '+1 416 555 0100')}</Field>
            <Field label="Hours">{I('hours', 'Monday to Friday, 9:00 AM to 5:00 PM')}</Field>
            <Field label="Timezone">{I('timezone', 'Eastern Time')}</Field>
            <Field label="Reply within (hours)">{I('response_hours', '24 to 48')}</Field>
          </div>
        </section>

        <section className="kit-card">
          <header className="kit-card-head"><h3>Shipping</h3></header>
          <Field label="Who ships orders">
            <Choice value={f.model} onChange={(v) => save({ model: v })} options={[['partners', 'Manufacturing partners'], ['own_stock', 'Our own stock']]} />
          </Field>
          <div className="kit-grid2">
            <Field label="Ships from" wide>{I('ships_from', 'our production partners\u2019 facilities in China')}</Field>
            <Field label="Processing (business days)">{I('processing_days', '1 to 3')}</Field>
            <Field label="Delivery (business days)">{I('delivery_days', '7 to 12')}</Field>
            <Field label="Other countries" hint="optional">{I('delivery_days_intl', '10 to 15')}</Field>
            <Field label="Duties & taxes">
              <Choice value={f.duties} onChange={(v) => save({ duties: v })} options={[['included', 'Included'], ['customer', 'Customer pays'], ['none', 'Not stated']]} />
            </Field>
          </div>
          <Toggle checked={f.free_shipping} onChange={(v) => save({ free_shipping: v })} label="Free shipping on every order" />
          {!f.free_shipping ? <Field label="Shipping cost sentence" wide>{I('shipping_note', 'Shipping is $4.99, free over $75.')}</Field> : null}
        </section>

        <section className="kit-card">
          <header className="kit-card-head"><h3>Returns & payments</h3></header>
          <div className="kit-grid2">
            <Field label="Return window (days)">{I('return_window', '30', { type: 'number' })}</Field>
            <Field label="Refund within (business days)">{I('refund_days', '5 to 10')}</Field>
            <Field label="Return shipping paid by">
              <Choice value={f.return_payer} onChange={(v) => save({ return_payer: v })} options={[['customer', 'Customer'], ['us', 'Us']]} />
            </Field>
            <Field label="Refund starts on">
              <Choice value={f.refund_trigger} onChange={(v) => save({ refund_trigger: v })} options={[['inspection', 'Inspection'], ['arrival', 'Arrival']]} />
            </Field>
            <Field label="We pay return shipping when items arrive" wide>{I('return_exceptions', 'damaged, faulty or wrong')}</Field>
          </div>
          <Field label="Payment methods at checkout" hint="exactly what checkout shows">
            <div className="kit-chips">
              {config.payments.map((p) => {
                const on = f.payments.includes(p);
                return <button key={p} type="button" aria-pressed={on} className={on ? 'on' : ''} onClick={() => save({ payments: on ? f.payments.filter((x) => x !== p) : [...f.payments, p] })}>{p}</button>;
              })}
            </div>
          </Field>
          <Toggle checked={f.sms} onChange={(v) => save({ sms: v })} label="We send SMS marketing (opt-in at checkout)" />
        </section>

        <section className="kit-card">
          <header className="kit-card-head"><h3>Brand voice</h3></header>
          <div className="kit-grid2">
            <Field label="Sells">{I('niche', 'women\u2019s clothing and shoes')}</Field>
            <Field label="For">{I('audience', 'women 35–65')}</Field>
            <Field label="Tone" wide>{I('tone', 'Warm, plain and factual')}</Field>
            <Field label="Story notes" hint="for About us" wide>{I('story', 'Who started it, why, what you care about. Facts only.', { multiline: true })}</Field>
          </div>
        </section>

        <section className="kit-card">
          <header className="kit-card-head">
            <h3>Hero products</h3>
            <span className="kit-muted">{f.products.length} of 5</span>
            <span className="kit-head-spacer" />
            <Btn icon="plus" onClick={() => setPicker(true)}>Pick</Btn>
          </header>
          {f.products.length ? (
            <div className="kit-hero-products">
              {f.products.map((p, i) => (
                <div key={p.id || i} className="kit-hero-product">
                  {p.image_url ? <img src={p.image_url} alt="" /> : <span className="kit-noimg"><Icon name="image" /></span>}
                  <div>
                    <strong>{p.title}</strong>
                    <input
                      className="kit-input slim"
                      placeholder="Material exactly as shipped (e.g. PU leather)"
                      defaultValue={p.material}
                      onBlur={(e) => {
                        if (e.target.value === p.material) return;
                        save({ products: f.products.map((x, j) => (j === i ? { ...x, material: e.target.value } : x)) });
                      }}
                    />
                  </div>
                  <Btn icon="close" aria-label="Remove" onClick={() => save({ products: f.products.filter((_, j) => j !== i) })} />
                </div>
              ))}
            </div>
          ) : <p className="kit-muted small">Start with 5 products for the GMC review. Their copy is written on the Product pages page.</p>}
        </section>
        <ProductPicker
          open={picker}
          onClose={() => setPicker(false)}
          config={config}
          brand={brand}
          max={5}
          initial={f.products}
          onDone={(list) => save({ products: list.map((p) => ({ ...p, material: f.products.find((x) => x.id === p.id)?.material || '' })) })}
        />
      </div>

      <aside className="kit-facts-preview">
        <div className="kit-card sticky">
          <header className="kit-card-head">
            <h3>How every page will say it</h3>
          </header>
          <ul className="kit-lines">
            {Object.entries(lines).map(([key, line]) => <li key={key}>{line}</li>)}
          </ul>
          <p className="kit-foot-note">Claude must reuse these word for word. The check flags anything else.</p>
        </div>
      </aside>
    </div>
  );
}

/* ───────────────────────── Pages ───────────────────────── */

function DocDrawer({ open, onClose, section, doc, issues, kit, onRewrite, onPrompt }) {
  const [view, setView] = useState('preview');
  const [html, setHtml] = useState(doc?.html || '');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [pasting, setPasting] = useState(false);
  useEffect(() => { setHtml(doc?.html || ''); }, [doc?.html, open]);
  useEffect(() => { if (open) { setView('preview'); setNote(''); setPasting(false); } }, [open]);
  if (!section) return null;
  const dirty = html !== (doc?.html || '');
  const save = async () => {
    setBusy(true);
    try {
      kit.apply(await api(`/api/kit/brands/${kit.id}/docs/${section.key}`, { method: 'PUT', body: { html } }));
      toast('Saved');
    } catch (e) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };
  const working = doc && (doc.status === 'queued' || doc.status === 'writing');
  return (
    <Drawer
      open={open}
      onClose={onClose}
      wide
      title={section.title}
      sub={statusText(doc)}
      actions={(
        <>
          <Btn icon="edit" onClick={onPrompt} title="Edit prompt">Prompt</Btn>
          {html ? <CopyBtn text={() => html} label="Copy HTML" /> : null}
          {dirty ? <Btn kind="primary" busy={busy} onClick={save}>Save</Btn> : null}
        </>
      )}
    >
      {issues.length ? (
        <ul className="kit-issues compact">
          {issues.map((i, n) => (
            <li key={n} className={i.severity}>
              <span className="kit-sev">{i.severity === 'must' ? 'Fix' : i.severity === 'should' ? 'Should' : 'Minor'}</span>
              <div><p>{i.message}</p>{i.quote ? <q>{i.quote}</q> : null}</div>
            </li>
          ))}
        </ul>
      ) : null}
      {doc?.html || pasting ? (
        <>
          <div className="kit-doc-bar">
            <Segments value={view} onChange={setView} options={[['preview', 'Preview'], ['html', 'HTML']]} label="View" />
            <span className="kit-muted small">{html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length} words</span>
          </div>
          {view === 'preview' && !pasting ? (
            <iframe className="kit-paper" title={`${section.title} preview`} sandbox="" srcDoc={`<!doctype html><meta charset="utf-8"><style>body{font:15px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1d1d1f;max-width:680px;margin:32px auto;padding:0 24px}h2{font-size:22px;margin:28px 0 8px;letter-spacing:-.01em}h3{font-size:16px;margin:22px 0 6px}p,li{color:#333}a{color:#0066cc}</style>${html}`} />
          ) : (
            <textarea className="kit-textarea mono tall" value={html} spellCheck={false} onChange={(e) => setHtml(e.target.value)} aria-label="HTML" />
          )}
        </>
      ) : (
        <Empty icon={working ? 'clock' : 'lines'} title={working ? 'Claude is on it' : 'Not written yet'} action={working ? null : <Btn icon="code" onClick={() => { setPasting(true); setView('html'); }}>Paste HTML</Btn>}>
          {working ? 'This page fills in as soon as Claude submits it.' : 'Write it with Claude below, or paste your own.'}
        </Empty>
      )}
      <div className="kit-rewrite">
        <input className="kit-input grow" placeholder={doc?.html ? 'What to change? (optional)' : 'Anything to add? (optional)'} value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') onRewrite(note); }} />
        <Btn kind="primary" icon="wand" disabled={working} onClick={() => onRewrite(note)}>{doc?.html ? 'Rewrite' : 'Write'}</Btn>
      </div>
    </Drawer>
  );
}

function PagesTab({ kit, config, openDoc, setTab }) {
  const { docs, audit, missing, writer } = kit.state;
  const prompts = usePromptIndex();
  const [prompt, setPrompt] = useState(null);
  const [busy, setBusy] = useState('');
  const byKey = useMemo(() => Object.fromEntries(docs.map((d) => [d.key, d])), [docs]);
  const sections = config.sections;
  const written = sections.filter((s) => byKey[s.key]?.status === 'written').length;
  const waiting = sections.filter((s) => ['queued', 'writing'].includes(byKey[s.key]?.status));
  const todo = sections.filter((s) => !byKey[s.key] || ['empty', 'failed'].includes(byKey[s.key].status));
  const taskIds = [...new Set(waiting.map((s) => byKey[s.key].task_id).filter(Boolean))];

  const write = async (keys, extra = '') => {
    setBusy(keys.join());
    try {
      const out = await api(`/api/kit/brands/${kit.id}/write`, { method: 'POST', body: { keys, extra } });
      kit.apply(out);
      toast(out.task.mode === 'api' ? 'Claude is writing' : `${keys.length} page${keys.length > 1 ? 's' : ''} sent to Claude`);
    } catch (e) { toast(e.message, 'bad'); } finally { setBusy(''); }
  };
  const cancel = async () => {
    for (const id of taskIds) {
      try { kit.apply(await api(`/api/kit/tasks/${id}/cancel`, { method: 'POST' })); } catch { /* already done */ }
    }
    toast('Cancelled');
  };
  const setMode = async (mode) => {
    try { await api('/api/kit/writer', { method: 'PUT', body: { mode } }); kit.load(); } catch (e) { toast(e.message, 'bad'); }
  };

  return (
    <>
      <div className="kit-progress">
        <div className="kit-progress-main">
          <strong>{written}<span>/{sections.length}</span></strong>
          <span>pages written</span>
          <i className="kit-bar"><b style={{ width: `${(written / sections.length) * 100}%` }} /></i>
        </div>
        <div className="kit-writer" title={writer.mode === 'api' ? `Direct API · ${writer.model}` : 'Your Claude plan, through the MOAR Desk connector'}>
          <Segments
            value={writer.mode}
            onChange={setMode}
            label="Writer"
            options={[['session', 'Claude plan'], ...(writer.api_available ? [['api', 'API']] : [])]}
          />
        </div>
        {todo.length ? (
          <Btn kind="primary" icon="wand" busy={busy === todo.map((s) => s.key).join()} onClick={() => write(todo.map((s) => s.key))}>
            Write {todo.length === sections.length ? 'all' : `${todo.length} missing`}
          </Btn>
        ) : (
          <Btn icon="wand" busy={busy === sections.map((s) => s.key).join()} onClick={() => write(sections.map((s) => s.key))}>Rewrite all</Btn>
        )}
      </div>

      {missing.length ? (
        <button type="button" className="kit-banner warn as-button" onClick={() => setTab('facts')}>
          <Icon name="alert" size={14} />
          <span>Fill in {missing.map((m) => m.label.toLowerCase()).join(', ')} first — pages use them word for word.</span>
          <Icon name="chevron-right" size={12} />
        </button>
      ) : null}

      {waiting.length && writer.mode === 'session' ? (
        <div className="kit-claude">
          <span className="kit-pulse" aria-hidden="true" />
          <div>
            <strong>{waiting.length} page{waiting.length > 1 ? 's' : ''} waiting for Claude</strong>
            <p>Open Claude with the MOAR Desk connector and say: <q>Write my pending Store Kit pages.</q></p>
          </div>
          <CopyBtn text={CLAUDE_ASK} label="Copy ask" kind="soft" />
          <Btn onClick={cancel}>Cancel</Btn>
        </div>
      ) : null}

      <div className="kit-list" role="list">
        {sections.map((s) => {
          const doc = byKey[s.key];
          const issues = audit.issues.filter((i) => i.doc === s.key);
          const st = dotFor(doc, issues);
          const working = doc && ['queued', 'writing'].includes(doc.status);
          return (
            <div key={s.key} role="listitem" className="kit-row" onClick={() => openDoc(s.key)} onKeyDown={(e) => { if (e.key === 'Enter') openDoc(s.key); }} tabIndex={0}>
              <Dot status={st} />
              <div className="kit-row-main">
                <strong>{s.title}</strong>
                <span>{s.hint}</span>
              </div>
              <span className={`kit-row-meta ${doc?.status === 'failed' ? 'bad' : ''}`}>
                {issues.length && doc?.status === 'written' ? <em className={issues.some((i) => i.severity === 'must') ? 'bad' : 'warn'}>{issues.length} to check</em> : null}
                {statusText(doc)}
              </span>
              <div className="kit-row-actions" onClick={(e) => e.stopPropagation()}>
                <Btn icon="edit" aria-label={`Edit ${s.title} prompt`} title="Edit prompt" className={prompts[`page:${s.key}`]?.edited ? 'marked' : ''} onClick={() => setPrompt(s)} />
                {doc?.html ? <CopyBtn text={doc.html} label="" aria-label={`Copy ${s.title} HTML`} title="Copy HTML" /> : null}
                <Btn icon="wand" disabled={working} busy={busy === s.key} onClick={() => write([s.key])}>{doc?.html ? 'Rewrite' : 'Write'}</Btn>
              </div>
            </div>
          );
        })}
      </div>
      <div className="kit-subtle-actions">
        <Btn icon="edit" onClick={() => setPrompt({ key: 'rules', title: 'House rules' })} className={prompts.rules?.edited ? 'marked' : ''}>House rules</Btn>
      </div>
      <PromptSheet
        open={Boolean(prompt)}
        id={prompt ? (prompt.key === 'rules' ? 'rules' : `page:${prompt.key}`) : ''}
        title={prompt ? `${prompt.title} prompt` : ''}
        placeholders={config.placeholders.page}
        onClose={() => setPrompt(null)}
      />
    </>
  );
}

/* ───────────────────────── Check ───────────────────────── */

const SEV_LABEL = { must: 'Must fix', should: 'Should fix', minor: 'Minor' };

function CheckTab({ kit, config, openDoc, setTab }) {
  const { audit, brand } = kit.state;
  const title = (key) => (key === 'facts' ? 'Facts' : config.sections.find((s) => s.key === key)?.title || key);
  const groups = ['must', 'should', 'minor'].map((sev) => [sev, audit.issues.filter((i) => i.severity === sev)]).filter(([, list]) => list.length);
  const ask = `Run the gmc-misrep-audit-appeal skill live on ${brand.facts.domain || 'my store'}: checkout, socials, structured data and product images.`;
  return (
    <>
      <div className={`kit-verdict ${audit.verdict === 'clean' ? 'good' : audit.counts.must ? 'bad' : 'warn'}`}>
        <span className="kit-verdict-icon"><Icon name={audit.verdict === 'clean' ? 'check' : 'alert'} size={18} /></span>
        <div>
          <strong>{audit.verdict === 'clean' ? 'Consistent' : `${audit.counts.must + audit.counts.should} to fix`}</strong>
          <span>{audit.pages} pages checked against your facts{audit.counts.minor ? ` · ${audit.counts.minor} minor` : ''}</span>
        </div>
      </div>

      {groups.length ? groups.map(([sev, list]) => (
        <section key={sev} className="kit-issue-group">
          <h4 className={sev}>{SEV_LABEL[sev]} <span>{list.length}</span></h4>
          <ul className="kit-issues">
            {list.map((i, n) => (
              <li key={n} className={sev}>
                <button type="button" className="kit-tag" onClick={() => (i.doc === 'facts' ? setTab('facts') : openDoc(i.doc))}>{title(i.doc)}</button>
                <div>
                  <p>{i.message}</p>
                  {i.quote ? <q>{i.quote}</q> : null}
                  {i.fix ? <small>{i.fix}</small> : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )) : null}

      {audit.table.length ? (
        <section className="kit-card">
          <header className="kit-card-head"><h3>Fact table</h3><span className="kit-muted">every value, every page</span></header>
          <div className="kit-table">
            {audit.table.map((row) => (
              <div key={row.fact} className={`kit-table-row ${row.consistent ? '' : 'bad'}`}>
                <span className="kit-table-fact">{row.fact}</span>
                <div className="kit-table-values">
                  {row.values.map((v) => (
                    <span key={v.value} className="kit-value"><b>{v.value}</b><small>{v.docs.map(title).join(', ')}</small></span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <div className="kit-live">
        <Icon name="globe" size={14} />
        <span>This checks the pages here. For the live site — checkout, socials, images — ask Claude to run the GMC audit skill.</span>
        <CopyBtn text={ask} label="Copy ask" kind="soft" />
      </div>
    </>
  );
}

/* ───────────────────────── Appeal ───────────────────────── */

function AppealTab({ kit }) {
  const { appeal, brand } = kit.state;
  const save = (patch) => kit.patch({ facts: patch }).catch((e) => toast(e.message, 'bad'));
  const over = appeal.summary_chars > appeal.summary_max;
  return (
    <>
      {appeal.warnings.length ? (
        <div className="kit-banner warn"><Icon name="alert" size={14} /><span>{appeal.warnings.join(' ')}</span></div>
      ) : null}
      <div className="kit-appeal-ids">
        <Field label="Merchant Center ID"><FactInput facts={brand.facts} name="gmc_id" onSave={save} placeholder="123456789" /></Field>
        <Field label="Ticket ID" hint="for follow-ups"><FactInput facts={brand.facts} name="ticket_id" onSave={save} placeholder="Optional" /></Field>
        <Field label="Signed by"><FactInput facts={brand.facts} name="owner_name" onSave={save} placeholder="Your name" /></Field>
      </div>
      <section className="kit-card">
        <header className="kit-card-head">
          <h3>Review summary</h3>
          <span className={`kit-count ${over ? 'bad' : ''}`}>{appeal.summary_chars} / {appeal.summary_max}</span>
          <span className="kit-head-spacer" />
          <CopyBtn text={appeal.summary} kind="primary" />
        </header>
        <p className="kit-pre">{appeal.summary}</p>
      </section>
      <section className="kit-card">
        <header className="kit-card-head"><h3>Appeal email</h3><span className="kit-head-spacer" /><CopyBtn text={appeal.email} kind="primary" /></header>
        <p className="kit-pre">{appeal.email}</p>
      </section>
      <section className="kit-card">
        <header className="kit-card-head"><h3>Follow-up</h3><span className="kit-muted">reply in the same ticket</span><span className="kit-head-spacer" /><CopyBtn text={appeal.followup} /></header>
        <p className="kit-pre muted">{appeal.followup}</p>
      </section>
      <ul className="kit-reminders">
        {appeal.reminders.map((r) => <li key={r}><Icon name="check" size={12} />{r}</li>)}
      </ul>
    </>
  );
}

/* ───────────────────────── Page ───────────────────────── */

export function ApprovePage() {
  const config = useKitConfig();
  const kit = useBrand();
  const [tab, setTab] = useState(() => sessionStorage.getItem('kit.approve.tab') || '');
  const [docKey, setDocKey] = useState('');
  const [prompt, setPrompt] = useState(null);
  const state = kit.state;
  useEffect(() => { if (tab) sessionStorage.setItem('kit.approve.tab', tab); }, [tab]);
  const current = tab || (state && state.missing.length ? 'facts' : 'pages');

  const docs = state?.docs || [];
  const written = docs.filter((d) => d.status === 'written' && config?.sections.some((s) => s.key === d.key)).length;
  const audit = state?.audit;
  const section = config?.sections.find((s) => s.key === docKey);
  const doc = docs.find((d) => d.key === docKey);

  const rewrite = async (extra) => {
    try {
      const out = await api(`/api/kit/brands/${kit.id}/write`, { method: 'POST', body: { keys: [docKey], extra } });
      kit.apply(out);
      toast(out.task.mode === 'api' ? 'Claude is writing' : 'Sent to Claude');
    } catch (e) { toast(e.message, 'bad'); }
  };

  return (
    <>
    <KitFrame kit={kit} config={config}>
      {state && config ? (
        <>
          <Segments
            value={current}
            onChange={setTab}
            label="Approval steps"
            options={[
              ['facts', 'Facts', state.missing.length ? { text: state.missing.length, tone: 'warn' } : null],
              ['pages', 'Pages', `${written}/${config.sections.length}`],
              ['check', 'Check', audit.counts.must ? { text: audit.counts.must, tone: 'bad' } : audit.verdict === 'clean' && written ? { text: '✓', tone: 'good' } : null],
              ['appeal', 'Appeal', null],
            ]}
          />
          <div className="kit-body">
            {current === 'facts' ? <FactsTab kit={kit} config={config} /> : null}
            {current === 'pages' ? <PagesTab kit={kit} config={config} openDoc={setDocKey} setTab={setTab} /> : null}
            {current === 'check' ? <CheckTab kit={kit} config={config} openDoc={setDocKey} setTab={setTab} /> : null}
            {current === 'appeal' ? <AppealTab kit={kit} /> : null}
          </div>
          <DocDrawer
            open={Boolean(docKey)}
            onClose={() => setDocKey('')}
            section={section}
            doc={doc}
            issues={(audit?.issues || []).filter((i) => i.doc === docKey)}
            kit={kit}
            onRewrite={rewrite}
            onPrompt={() => { setPrompt(section); setDocKey(''); }}
          />
          <PromptSheet
            open={Boolean(prompt)}
            id={prompt ? `page:${prompt.key}` : ''}
            title={prompt ? `${prompt.title} prompt` : ''}
            placeholders={config.placeholders.page}
            onClose={() => setPrompt(null)}
          />
        </>
      ) : null}
    </KitFrame>
    <Toaster />
    </>
  );
}
