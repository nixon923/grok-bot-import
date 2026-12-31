import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { SupportAccess } from '../SupportAccess.jsx';
import './support.css';

const FIELDS = [
  ['display_name', 'Store name (shown to customers)', 'text'],
  ['support_email', 'Send From / receive at', 'text'],
  ['aliases', 'Extra inbound addresses (comma separated)', 'text'],
  ['signature', 'Signature', 'text'],
  ['return_address', 'Return address', 'textarea'],
  ['refund_policy_url', 'Refund policy URL', 'text'],
  ['ships_from_statement', 'Ships-from statement', 'textarea'],
  ['delay_code', 'Delay code', 'text'],
  ['delay_code_pct', 'Delay code %', 'number'],
  ['ladder_first_pct', 'First offer %', 'number'],
  ['ladder_label_pct', 'Label-request offer %', 'number'],
  ['cancel_window_hours', 'Cancel window (hours)', 'number'],
  ['return_window_days', 'Return window (days)', 'number'],
  ['delay_comp_threshold_days', 'Delay threshold (days)', 'number'],
  ['vip_order_value', 'VIP order value', 'number'],
  ['sla_hours', 'Reply SLA (hours)', 'number'],
  ['qa_sample_rate', 'QA sample rate (0–1)', 'number'],
  ['jurisdiction', 'Jurisdiction', 'text'],
  ['currency', 'Currency', 'text'],
  ['ai_disclosure_mode', 'AI disclosure (on_ask / footer / off)', 'text'],
  ['tone_profile', 'Tone', 'text'],
  ['va_refund_max_pct', 'VA can refund up to (%). 0 = manager only', 'number'],
  ['supplier_whatsapp', 'Supplier WhatsApp number', 'text'],
  ['supplier_contact', 'Supplier contact (name / note)', 'text'],
];

const POLL_LABELS = { 0: 'Off', 15: '15 minutes', 30: '30 minutes', 60: '1 hour', 180: '3 hours', 360: '6 hours', 720: '12 hours' };
const SOURCE_LABELS = { claude: 'Claude (my Claude plan)', grok: 'Grok Bot', claude_api: 'Claude API key (instant)', api: 'Vertex / Gemini (instant)', auto: 'Auto (Claude if active, else instant)' };
const WAIT_LABELS = { 15: '15 minutes', 30: '30 minutes', 60: '1 hour', 120: '2 hours', 240: '4 hours', 480: '8 hours', 720: '12 hours', 1440: '24 hours' };

const SEND_AS_MARK = { verified: '✓ verified', missing: '✗ missing', unknown: '? unknown' };

export function SupportSettings() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  function flash(message) {
    setToast(message);
    setTimeout(() => setToast(''), 3500);
  }

  function load() {
    return api('/api/cs/stores').then(setData).catch((err) => setError(err.message || 'Could not load support settings.'));
  }

  useEffect(() => { load(); }, []);

  if (error) return <p className="spy2-error" role="alert">{error}</p>;
  if (!data) return <p className="spy2-empty">Loading…</p>;

  const owners = data.stores.filter((store) => !store.mailbox_slug);
  const nameOf = (slug) => data.stores.find((s) => s.store_slug === slug)?.display_name || slug;

  return (
    <div className="cs-settings">
      {data.mock ? <p className="ads-sample cs-mock">Sample mail mode — nothing real connects or sends.</p> : null}

      <DeskSettings onError={flash} onSaved={() => flash('Saved')} />
      <Autopilot onError={flash} onSaved={() => flash('Saved')} />
      <OrderChecks onError={flash} onSaved={() => flash('Saved')} />
      <InboxCoverage onError={flash} onImported={() => flash('Brought in')} />

      <section className="cs-card" aria-label="Support login">
        <h2>Support login</h2>
        <p className="cs-dim">One password for your support hire. It opens only the Support queue, nothing else.</p>
        <SupportAccess />
      </section>

      {data.mailboxes.map((mailbox) => (
        <MailboxCard
          key={mailbox.mailbox_slug}
          mailbox={mailbox}
          ownerName={nameOf(mailbox.mailbox_slug)}
          nameOf={nameOf}
          gmailClientSet={data.gmail_client_set}
          onError={flash}
        />
      ))}

      {data.stores.map((store) => (
        <StoreCard
          key={store.store_slug}
          store={store}
          owners={owners}
          nameOf={nameOf}
          gmailClientSet={data.gmail_client_set}
          onSaved={() => { load(); flash('Saved'); }}
          onError={flash}
        />
      ))}

      {data.available_stores?.length ? (
        <AddStore available={data.available_stores} owners={owners} onAdded={() => { load(); flash('Store added'); }} onError={flash} />
      ) : null}

      <Team onError={flash} />
      <Macros stores={data.stores} onError={flash} />
      <Playbook stores={data.stores} onError={flash} />
      <ChangeLog onError={flash} onUndone={() => { load(); flash('Undone'); }} />
      {toast ? <div className="spy2-toast">{toast}</div> : null}
    </div>
  );
}

function MailboxCard({ mailbox, ownerName, nameOf, gmailClientSet, onError }) {
  const gmail = mailbox.gmail || {};
  const sendAs = mailbox.send_as;

  async function connect() {
    try {
      const body = await api(`/api/cs/gmail/start?store=${mailbox.mailbox_slug}`);
      window.location.href = body.url;
    } catch (err) {
      onError(err.message || 'Gmail OAuth is not configured');
    }
  }

  return (
    <section className="cs-store cs-mailbox">
      <header className="cs-store-head">
        <div>
          <h2>Mailbox · {ownerName}</h2>
          <p className="cs-dim">One Gmail inbox serves {mailbox.stores.map(nameOf).join(' + ')}. Mail is filed by the address it was sent to; replies go out From that store&apos;s address.</p>
        </div>
      </header>
      <p className="cs-gmail">
        Gmail:{' '}
        {gmail.connected ? <b className="good">{gmail.email || 'connected'}</b> : <span className="cs-dim">not connected</span>}
        {gmail.last_error ? <span className="cs-risk"> · {gmail.last_error}{/invalid_grant/.test(gmail.last_error) ? ' (reconnect)' : ''}</span> : null}
        <button type="button" className="spy2-text" onClick={connect} disabled={!gmailClientSet}>{gmail.connected ? 'Reconnect' : 'Connect Gmail'}</button>
        {!gmailClientSet ? <span className="cs-dim"> set GMAIL_OAUTH_CLIENT_ID first</span> : null}
      </p>
      <table className="cs-sendas">
        <thead><tr><th>Send-as address</th><th>Store</th><th>Status</th></tr></thead>
        <tbody>
          {(sendAs?.addresses || []).map((row) => (
            <tr key={row.store_slug}>
              <td>{row.email || <span className="cs-dim">not set</span>}</td>
              <td className="cs-dim">{nameOf(row.store_slug)}</td>
              <td className={`cs-sendas-${row.status}`}>{SEND_AS_MARK[row.status] || row.status}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {sendAs && !sendAs.ok && sendAs.error ? <p className="cs-hint">{sendAs.error}. Add each address in Gmail › Settings › Accounts › Send mail as.</p> : null}
    </section>
  );
}

function StoreCard({ store, owners, nameOf, gmailClientSet, onSaved, onError }) {
  const [form, setForm] = useState(() => Object.fromEntries(FIELDS.map(([key]) => [key, store[key] ?? ''])));
  const [locale, setLocale] = useState(store.locale || 'en-US');
  const [mailbox, setMailbox] = useState(store.mailbox_slug || '');
  const [enabled, setEnabled] = useState(Boolean(store.enabled));
  const [claudeDrafting, setClaudeDrafting] = useState(store.claude_drafting !== 0);
  const [autoSend, setAutoSend] = useState(Boolean(store.auto_send_low_risk));
  const [pushback, setPushback] = useState(store.pushback_first !== 0);
  const [source, setSource] = useState(store.drafting_source || '');
  const [saving, setSaving] = useState(false);

  const set = (key) => (event) => setForm((old) => ({ ...old, [key]: event.target.value }));

  async function save() {
    setSaving(true);
    try {
      const body = { ...form, enabled, claude_drafting: claudeDrafting, auto_send_low_risk: autoSend, pushback_first: pushback, locale, mailbox_slug: mailbox || null, drafting_source: source || null };
      for (const [key, , type] of FIELDS) {
        if (type === 'number') body[key] = Number(form[key]);
      }
      await api(`/api/cs/stores/${store.store_slug}`, { method: 'PUT', body });
      onSaved();
    } catch (err) {
      onError(err.message || 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  async function pickName() {
    setSaving(true);
    try {
      const body = await api(`/api/cs/stores/${store.store_slug}/pick-name`, { method: 'POST', body: {} });
      setForm((old) => ({ ...old, signature: body.store.signature }));
      onSaved();
    } catch (err) {
      onError(err.message || 'Could not pick a name');
    } finally {
      setSaving(false);
    }
  }

  const ownerChoices = owners.filter((owner) => owner.store_slug !== store.store_slug);

  return (
    <section className="cs-store">
      <header className="cs-store-head">
        <div>
          <h2>{store.display_name || nameOf(store.store_slug)}</h2>
          <p className="cs-dim">
            Agent <b>{store.agent_name}</b>
            <button type="button" className="ads-clear cs-pick" onClick={pickName} disabled={saving}>Pick a new name</button>
          </p>
        </div>
        <label className="cs-kill">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          Enabled
        </label>
        <label className="cs-kill" title="New tickets wait for a Claude draft; Gemini takes over after the fallback window.">
          <input type="checkbox" checked={claudeDrafting} onChange={(event) => setClaudeDrafting(event.target.checked)} />
          Claude drafts
        </label>
        <label className="cs-kill" title="Only simple WISMO replies with a tracking number and clean QA. Never refunds, cancellations, disputes or anything flagged. Manager only.">
          <input type="checkbox" checked={autoSend} onChange={(event) => setAutoSend(event.target.checked)} />
          Auto-send low-risk tracking replies — Off by default
        </label>
        <label className="cs-kill" title="The first reply to a return or size ask offers no money: it asks what is wrong and for photos. The refund ladder starts on their answer.">
          <input type="checkbox" checked={pushback} onChange={(event) => setPushback(event.target.checked)} />
          Push back first on returns
        </label>
      </header>

      <div className="cs-grid">
        <label className="cs-field">
          <span>Language</span>
          <select value={locale} onChange={(event) => setLocale(event.target.value)}>
            <option value="en-US">American (en-US)</option>
            <option value="en-GB">British (en-GB)</option>
            <option value="de-DE">German (de-DE)</option>
            <option value="fr-FR">French (fr-FR)</option>
            <option value="es-ES">Spanish (es-ES)</option>
            <option value="nl-NL">Dutch (nl-NL)</option>
            <option value="it-IT">Italian (it-IT)</option>
          </select>
        </label>
        <label className="cs-field">
          <span>Mailbox</span>
          <select value={mailbox} onChange={(event) => setMailbox(event.target.value)}>
            <option value="">Own Gmail account</option>
            {ownerChoices.map((owner) => <option key={owner.store_slug} value={owner.store_slug}>Alias on {owner.display_name || owner.store_slug}</option>)}
          </select>
        </label>
        <label className="cs-field">
          <span>Revise uses</span>
          <select value={source} onChange={(event) => setSource(event.target.value)}>
            <option value="">Same as all stores</option>
            {Object.entries(SOURCE_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        {FIELDS.map(([key, label, type]) => (
          <label key={key} className={`cs-field ${type === 'textarea' ? 'cs-field-wide' : ''}`}>
            <span>{label}</span>
            {type === 'textarea'
              ? <textarea rows={2} value={form[key]} onChange={set(key)} />
              : <input type={type} step={key === 'qa_sample_rate' ? '0.05' : undefined} value={form[key]} onChange={set(key)} />}
            {key === 'refund_policy_url' && store.refund_url_hint ? <small className="cs-hint">{store.refund_url_hint}</small> : null}
          </label>
        ))}
      </div>

      <div className="cs-actions">
        <button type="button" className="spy2-primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </section>
  );
}

function AddStore({ available, owners, onAdded, onError }) {
  const [slug, setSlug] = useState(available[0]?.slug || '');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [mailbox, setMailbox] = useState(owners[0]?.store_slug || '');
  const [locale, setLocale] = useState('en-US');
  const [saving, setSaving] = useState(false);

  async function add() {
    setSaving(true);
    try {
      const picked = available.find((row) => row.slug === slug);
      await api('/api/cs/stores', {
        method: 'POST',
        body: { store_slug: slug, display_name: name || picked?.name, support_email: email, mailbox_slug: mailbox || null, locale, currency: picked?.currency },
      });
      setName('');
      setEmail('');
      onAdded();
    } catch (err) {
      onError(err.message || 'Could not add the store');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="cs-store">
      <header className="cs-store-head"><div><h2>Add a store</h2><p className="cs-dim">Add it as another address on the same mailbox. No code change needed.</p></div></header>
      <div className="cs-grid">
        <label className="cs-field"><span>Store</span>
          <select value={slug} onChange={(event) => setSlug(event.target.value)}>
            {available.map((row) => <option key={row.slug} value={row.slug}>{row.name || row.slug}</option>)}
          </select>
        </label>
        <label className="cs-field"><span>Name shown to customers</span><input type="text" value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label className="cs-field"><span>Send From / receive at</span><input type="text" placeholder="support@store.com" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
        <label className="cs-field"><span>Mailbox</span>
          <select value={mailbox} onChange={(event) => setMailbox(event.target.value)}>
            <option value="">Own Gmail account</option>
            {owners.map((owner) => <option key={owner.store_slug} value={owner.store_slug}>Alias on {owner.display_name || owner.store_slug}</option>)}
          </select>
        </label>
        <label className="cs-field"><span>Language</span>
          <select value={locale} onChange={(event) => setLocale(event.target.value)}>
            <option value="en-US">American (en-US)</option>
            <option value="en-GB">British (en-GB)</option>
            <option value="de-DE">German (de-DE)</option>
            <option value="fr-FR">French (fr-FR)</option>
            <option value="es-ES">Spanish (es-ES)</option>
            <option value="nl-NL">Dutch (nl-NL)</option>
            <option value="it-IT">Italian (it-IT)</option>
          </select>
        </label>
      </div>
      <div className="cs-actions"><button type="button" className="spy2-primary" disabled={saving || !slug} onClick={add}>{saving ? 'Adding…' : 'Add store'}</button></div>
    </section>
  );
}

function Macros({ stores, onError }) {
  const [macros, setMacros] = useState(null);
  const [editing, setEditing] = useState(null); // { id?, title, body, store_slug }

  const reload = () => api('/api/cs/macros').then((body) => setMacros(body.macros)).catch((err) => onError(err.message || 'Could not load macros'));
  useEffect(() => { reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function save() {
    try {
      const payload = { title: editing.title, body: editing.body, store_slug: editing.store_slug || null };
      if (editing.id) await api(`/api/cs/macros/${editing.id}`, { method: 'PUT', body: payload });
      else await api('/api/cs/macros', { method: 'POST', body: payload });
      setEditing(null);
      reload();
    } catch (err) {
      onError(err.message || 'Could not save the macro');
    }
  }

  async function remove(id) {
    try {
      await api(`/api/cs/macros/${id}`, { method: 'DELETE' });
      if (editing?.id === id) setEditing(null);
      reload();
    } catch (err) {
      onError(err.message || 'Could not delete the macro');
    }
  }

  const label = (slug) => (slug ? stores.find((s) => s.store_slug === slug)?.display_name || slug : 'All stores');

  return (
    <section className="cs-store cs-macros">
      <header className="cs-store-head">
        <div><h2>Macros</h2><p className="cs-dim">Canned text that drops into the reply box. Use {'{{order_number}}'}, {'{{tracking_url}}'}, {'{{return_address}}'} and friends. Macros never send.</p></div>
        <button type="button" className="spy2-text" onClick={() => setEditing({ title: '', body: '', store_slug: '' })}>New macro</button>
      </header>
      {macros === null ? <p className="spy2-empty">Loading…</p> : (
        <ul className="cs-macro-list">
          {macros.map((macro) => (
            <li key={macro.id}>
              <button type="button" className="cs-macro-row" onClick={() => setEditing({ id: macro.id, title: macro.title, body: macro.body, store_slug: macro.store_slug || '' })}>
                <b>{macro.title}</b><span className="cs-dim">{label(macro.store_slug)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <div className="cs-macro-edit">
          <label className="cs-field"><span>Title</span><input type="text" value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} /></label>
          <label className="cs-field"><span>Store</span>
            <select value={editing.store_slug} onChange={(event) => setEditing({ ...editing, store_slug: event.target.value })}>
              <option value="">All stores</option>
              {stores.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.display_name || s.store_slug}</option>)}
            </select>
          </label>
          <label className="cs-field cs-field-wide"><span>Text</span><textarea rows={5} value={editing.body} onChange={(event) => setEditing({ ...editing, body: event.target.value })} /></label>
          <div className="cs-actions">
            <button type="button" className="spy2-primary" onClick={save} disabled={!editing.title.trim() || !editing.body.trim()}>Save macro</button>
            {editing.id ? <button type="button" className="ghost cs-danger" onClick={() => remove(editing.id)}>Delete</button> : null}
            <button type="button" className="ghost" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

// Team: VAs and managers for the "Working as" picker. A workflow role, not a security boundary.
function Team({ onError }) {
  const [agents, setAgents] = useState(null);
  const [name, setName] = useState('');
  const [role, setRole] = useState('va');

  const load = () => api('/api/cs/agents').then((body) => setAgents(body.agents)).catch((err) => onError(err.message || 'Could not load the team'));
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function change(id, patch) {
    try {
      await api(`/api/cs/agents/${id}`, { method: 'PUT', body: patch });
      await load();
    } catch (err) {
      onError(err.message || 'Could not save');
    }
  }

  async function add(event) {
    event.preventDefault();
    if (!name.trim()) return;
    try {
      await api('/api/cs/agents', { method: 'POST', body: { name: name.trim(), role } });
      setName('');
      await load();
    } catch (err) {
      onError(err.message || 'Could not add');
    }
  }

  return (
    <section className="cs-store cs-team">
      <header className="cs-store-head">
        <div>
          <h2>Team</h2>
          <p className="cs-dim">Pick who you are with &ldquo;Working as&rdquo; on the Support page. Roles shape the workflow (VAs cannot approve money actions); everyone still shares the admin password, so this is not a security boundary.</p>
        </div>
      </header>
      <ul className="cs-team-rows">
        {(agents || []).map((agent) => (
          <li key={agent.id} className={agent.active ? '' : 'cs-dim'}>
            <input type="text" defaultValue={agent.name} aria-label="Name" onBlur={(event) => { if (event.target.value.trim() && event.target.value !== agent.name) change(agent.id, { name: event.target.value }); }} />
            <select value={agent.role} aria-label="Role" onChange={(event) => change(agent.id, { role: event.target.value })}>
              <option value="va">VA</option>
              <option value="manager">Manager</option>
            </select>
            <label className="cs-kill"><input type="checkbox" checked={Boolean(agent.active)} onChange={(event) => change(agent.id, { active: event.target.checked })} />Active</label>
          </li>
        ))}
        {agents && !agents.length ? <li className="cs-dim">No team members yet.</li> : null}
      </ul>
      <form className="cs-team-add" onSubmit={add}>
        <input type="text" value={name} placeholder="Name" aria-label="New member name" onChange={(event) => setName(event.target.value)} />
        <select value={role} aria-label="New member role" onChange={(event) => setRole(event.target.value)}>
          <option value="va">VA</option>
          <option value="manager">Manager</option>
        </select>
        <button type="submit" className="spy2-text" disabled={!name.trim()}>Add</button>
      </form>
    </section>
  );
}

// v4: who writes replies, how long to wait for them, how often to check email.
const WRITERS = [
  { key: 'claude', title: 'Claude (my Claude plan)', text: 'A scheduled Claude session reads each ticket with the full thread and order, and writes the draft through the MOAR Desk connector. Uses your Claude subscription.' },
  { key: 'grok', title: 'Grok Bot', text: 'Grok Bot writes drafts through the same MOAR Desk connector (cs_list_pending_drafts → cs_submit_draft). Turn off Grok\'s own Gmail replies so only one writer answers.' },
  { key: 'claude_api', title: 'Claude API key', text: 'Instant drafts from Claude with an Anthropic API key (Settings → Copy). Billed per use.', needs: 'claude_api' },
  { key: 'api', title: 'Vertex / Gemini', text: 'Instant drafts from Google. Works when Vertex or a Gemini key is set.', needs: 'vertex' },
  { key: 'auto', title: 'Auto', text: 'Claude while a Claude session is working; otherwise an instant draft so nothing waits.' },
];

function agentLine(agent) {
  if (!agent) return '';
  if (agent.agent_active) return `Active · last seen ${agent.last_agent_at ? new Date(agent.last_agent_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'just now'}`;
  return agent.last_agent_at ? `Not working now · last seen ${new Date(agent.last_agent_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : 'Not seen yet: set up the scheduled task (docs/cs/AGENT_HANDOFF.md)';
}

function DeskSettings({ onError, onSaved }) {
  const [data, setData] = useState(null);
  useEffect(() => { api('/api/cs/desk/settings').then(setData).catch(() => {}); }, []);
  if (!data) return null;
  async function change(patch) {
    try {
      const out = await api('/api/cs/desk/settings', { method: 'PUT', body: patch });
      setData((old) => ({ ...old, settings: { ...old.settings, ...out.settings } }));
      onSaved();
    } catch (err) {
      onError(err.message || 'Save failed');
    }
  }
  const poll = Number(data.settings.poll_minutes);
  const choices = data.poll_choices.includes(poll) ? data.poll_choices : [...data.poll_choices, poll].sort((a, b) => a - b);
  const wait = Number(data.settings.agent_wait_minutes);
  const waitChoices = (data.wait_choices || []).includes(wait) ? data.wait_choices || [] : [...(data.wait_choices || []), wait].filter(Number.isFinite).sort((a, b) => a - b);
  const source = data.settings.drafting_source || 'auto';
  const writers = data.writers || {};
  const ready = (w) => !w.needs || (w.needs === 'vertex' ? writers.vertex || writers.gemini : writers[w.needs]);
  const agentBased = ['claude', 'grok', 'auto'].includes(source);
  return (
    <section className="cs-store">
      <header className="cs-store-head"><div><h2>Who writes replies</h2><p className="cs-dim">Every draft gets the whole thread, the live Shopify order and your playbook. Nothing is ever sent without a click.</p></div></header>
      <div className="cs-writers" role="radiogroup" aria-label="Who writes replies">
        {WRITERS.map((w) => (
          <label key={w.key} className={`cs-writer ${source === w.key ? 'cs-writer-on' : ''}`}>
            <input type="radio" name="writer" value={w.key} checked={source === w.key} onChange={() => change({ drafting_source: w.key })} />
            <span>
              <b>{w.title}</b>
              <small>{w.text}</small>
              {['claude', 'grok'].includes(w.key) && source === w.key ? <em className={data.agent?.agent_active ? 'cs-writer-ok' : ''}>{agentLine(data.agent)}</em> : null}
              {!ready(w) ? <em className="cs-writer-warn">Not set up yet: drafts fall back to the template.</em> : null}
            </span>
          </label>
        ))}
      </div>
      <div className="cs-grid">
        {agentBased ? (
          <label className="cs-field">
            <span>If no draft after</span>
            <select value={String(wait)} onChange={(event) => change({ agent_wait_minutes: Number(event.target.value) })}>
              {waitChoices.map((n) => <option key={n} value={String(n)}>{WAIT_LABELS[n] || `${n} minutes`}, write it instantly</option>)}
            </select>
          </label>
        ) : null}
        <label className="cs-field">
          <span>Check email every</span>
          <select value={String(poll)} onChange={(event) => change({ poll_minutes: Number(event.target.value) })}>
            {choices.map((n) => <option key={n} value={String(n)}>{POLL_LABELS[n] || `${n} minutes`}</option>)}
          </select>
        </label>
      </div>
    </section>
  );
}

// v5 Autopilot: the desk sends the safest replies by itself after a short hold, so a person
// only reads money, risk and anything unusual. Off per store until you switch it on.
function Autopilot({ onError, onSaved }) {
  const [data, setData] = useState(null);
  const load = () => api('/api/cs/autopilot').then(setData).catch(() => {});
  useEffect(() => { load(); }, []);
  if (!data) return null;
  async function setDesk(patch) {
    try {
      await api('/api/cs/desk/settings', { method: 'PUT', body: patch });
      await load();
      onSaved();
    } catch (err) { onError(err.message || 'Save failed'); }
  }
  async function setStore(slug, on) {
    try {
      await api(`/api/cs/stores/${slug}`, { method: 'PUT', body: { auto_send_low_risk: on } });
      await load();
      onSaved();
    } catch (err) { onError(err.message || 'Save failed'); }
  }
  function toggleKind(key) {
    const next = data.kinds.includes(key) ? data.kinds.filter((k) => k !== key) : [...data.kinds, key];
    setDesk({ autopilot_kinds: next.join(',') });
  }
  const anyOn = data.stores.some((s) => s.on);
  return (
    <section className="cs-store" aria-label="Autopilot">
      <header className="cs-store-head">
        <div>
          <h2>Autopilot</h2>
          <p className="cs-dim">Sends the simple, safe replies for you after a short hold. Never money, refunds, cancels, chargebacks, photos or anything the desk is unsure about. Those always wait for a person.</p>
        </div>
      </header>
      <div className="cs-auto-stores">
        {data.stores.map((s) => (
          <label key={s.store_slug} className="cs-switch">
            <input type="checkbox" checked={s.on} onChange={(event) => setStore(s.store_slug, event.target.checked)} />
            <span><b>{s.name}</b><small>{s.on ? `On · ${s.sent_today} sent today` : 'Off'}</small></span>
          </label>
        ))}
      </div>
      <fieldset className="cs-kinds" disabled={!anyOn}>
        <legend>What it may send</legend>
        {data.catalog.map((k) => (
          <label key={k.key} className="cs-check">
            <input type="checkbox" checked={data.kinds.includes(k.key)} onChange={() => toggleKind(k.key)} />
            <span>{k.label}</span>
          </label>
        ))}
      </fieldset>
      <div className="cs-grid">
        <label className="cs-field">
          <span>Wait before sending</span>
          <select value={String(data.hold_minutes)} disabled={!anyOn} onChange={(event) => setDesk({ autopilot_hold_minutes: Number(event.target.value) })}>
            {[...new Set([0, 5, 10, 30, 60, 120, data.hold_minutes])].sort((a, b) => a - b).map((n) => <option key={n} value={String(n)}>{n === 0 ? 'Send right away' : n < 60 ? `${n} minutes` : `${n / 60} hour${n === 60 ? '' : 's'}`}</option>)}
          </select>
        </label>
        <label className="cs-field">
          <span>Most per store per day</span>
          <select value={String(data.daily_cap)} disabled={!anyOn} onChange={(event) => setDesk({ autopilot_daily_cap: Number(event.target.value) })}>
            {[...new Set([25, 50, 100, 150, 300, 500, data.daily_cap])].sort((a, b) => a - b).map((n) => <option key={n} value={String(n)}>{n}</option>)}
          </select>
        </label>
      </div>
      {data.recent?.length ? (
        <details className="cs-recent">
          <summary>Last {data.recent.length} sent by Autopilot</summary>
          <ul>
            {data.recent.map((r) => <li key={`${r.ticket_id}${r.created_at}`}><b>{r.customer_name || r.customer_email || `#${r.ticket_id}`}</b> <span>{String(r.subject || '').slice(0, 60)}</span> <em>{new Date(r.created_at).toLocaleString()}</em></li>)}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

// v5, R122: a new order Shopify marks medium (or high) risk gets a "we've received your order,
// tell us if you did not place it" email. "Not me" goes to a manager to cancel.
function OrderChecks({ onError, onSaved }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => api('/api/cs/order-checks?days=14&limit=30').then(setData).catch(() => {});
  useEffect(() => { load(); }, []);
  if (!data) return null;
  async function setStore(slug, patch) {
    try {
      await api(`/api/cs/stores/${slug}`, { method: 'PUT', body: patch });
      await load();
      onSaved();
    } catch (err) { onError(err.message || 'Save failed'); }
  }
  async function run(path, done) {
    setBusy(true);
    try {
      await api(path, { method: 'POST', body: {} });
      await load();
      onSaved(done);
    } catch (err) { onError(err.message || 'Failed'); } finally { setBusy(false); }
  }
  const c = data.counts || {};
  return (
    <section className="cs-store" aria-label="Medium-risk orders">
      <header className="cs-store-head">
        <div>
          <h2>Medium-risk orders</h2>
          <p className="cs-dim">New orders Shopify marks medium risk get one email: "We've received your order, tell us if you did not place it". Shipping does not wait for an answer. "Not me" goes to a manager. Open the order's email, then More, to copy the proof for a dispute. Up to {data.daily_cap} a day per store.</p>
        </div>
        <button type="button" className="spy2-text" disabled={busy} onClick={() => run('/api/cs/order-checks/scan', 'Checked')}>Check now</button>
      </header>
      <div className="cs-auto-stores">
        {data.stores.map((s) => (
          <div key={s.store_slug} className="cs-oc-store">
            <label className="cs-switch">
              <input type="checkbox" checked={s.enabled} onChange={(event) => setStore(s.store_slug, { order_check_enabled: event.target.checked })} />
              <span><b>{s.name}</b><small>{s.enabled ? 'Medium risk' : 'Off'}</small></span>
            </label>
            <label className="cs-check">
              <input type="checkbox" checked={s.high} disabled={!s.enabled} onChange={(event) => setStore(s.store_slug, { order_check_high: event.target.checked })} />
              <span>Also high risk</span>
            </label>
          </div>
        ))}
      </div>
      <p className="cs-oc-counts">
        <span><b>{c.sent || 0}</b> sent</span>
        <span><b>{c.confirmed || 0}</b> confirmed</span>
        <span className={c.denied ? 'cs-bad' : ''}><b>{c.denied || 0}</b> not them</span>
        <span><b>{c.no_reply || 0}</b> no objection</span>
        {c.failed ? <span className="cs-bad"><b>{c.failed}</b> failed</span> : null}
        <em>last 14 days</em>
      </p>
      {data.checks?.length ? (
        <ul className="cs-oc-list">
          {data.checks.slice(0, 12).map((r) => (
            <li key={r.id}>
              <b>{r.order_number}</b>
              <span>{r.first_name || r.email}</span>
              <em className={`cs-oc-${r.status}`}>{r.status_text}</em>
              {r.status === 'failed' ? <button type="button" className="spy2-text" disabled={busy} onClick={() => run(`/api/cs/order-checks/${r.id}/retry`, 'Sent')}>Retry</button> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

// v4: emails the desk saw but did not turn into tickets, and a search to bring any email in.
function InboxCoverage({ onError, onImported }) {
  const [data, setData] = useState(null);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const load = () => api('/api/cs/intake/skips?days=14').then(setData).catch(() => {});
  useEffect(() => { load(); }, []);
  async function bring(body) {
    setBusy(true);
    setResult('');
    try {
      const out = await api('/api/cs/intake/import', { method: 'POST', body });
      const rows = out.results || [];
      const made = rows.filter((r) => r.ticket_id);
      const failed = rows.find((r) => r.outcome === 'error');
      setResult(made.length ? `Brought in ${made.length} email${made.length === 1 ? '' : 's'}. They are in the Support inbox now.` : failed ? `Could not search Gmail: ${failed.error}` : rows.length ? 'Found it, but it was already in the desk.' : 'Nothing in Gmail matched that.');
      load();
      if (made.length) onImported?.();
    } catch (err) {
      onError(err.message || 'Import failed');
    } finally {
      setBusy(false);
    }
  }
  const skips = data?.skips || [];
  return (
    <section className="cs-store" id="coverage">
      <header className="cs-store-head"><div><h2>Inbox coverage</h2><p className="cs-dim">The desk reads all mail (not only the Inbox tab) every few minutes. These are the emails it chose not to open as tickets in the last 14 days, and why.</p></div></header>
      <form className="cs-find" onSubmit={(event) => { event.preventDefault(); if (query.trim()) bring({ query: query.trim() }); }}>
        <input type="text" value={query} placeholder="Find a missing email: their address, a subject, or a Gmail link" aria-label="Find a missing email" onChange={(event) => setQuery(event.target.value)} />
        <button type="submit" disabled={busy || !query.trim()}>{busy ? 'Searching…' : 'Bring in'}</button>
      </form>
      {result ? <p className="cs-dim" role="status">{result}</p> : null}
      {!data ? <p className="cs-dim">Loading…</p> : !skips.length ? <p className="cs-dim">Nothing skipped. Every customer email became a ticket.</p> : (
        <ul className="cs-skips">
          {skips.slice(0, 40).map((s) => (
            <li key={s.gmail_thread_id}>
              <span className="cs-skip-main">
                <b>{s.subject || '(no subject)'}</b>
                <small>{s.from_email || 'unknown sender'} · {new Date(s.seen_at).toLocaleDateString([], { month: 'short', day: 'numeric' })}</small>
                <em>{s.reason_text}</em>
              </span>
              <button type="button" disabled={busy} onClick={() => bring({ thread_id: s.gmail_thread_id })}>Bring in</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// R99: the playbook drafting follows, editable as rules. Every edit is logged and undoable.
function Playbook({ stores, onError }) {
  const [store, setStore] = useState('');
  const [rules, setRules] = useState(null);
  const [editing, setEditing] = useState(null);
  const load = () => api(`/api/cs/playbook${store ? `?store=${store}` : ''}`).then((body) => setRules(body.rules)).catch(() => {});
  useEffect(() => { load(); }, [store]); // eslint-disable-line react-hooks/exhaustive-deps
  async function save(rule) {
    try {
      await api('/api/cs/playbook', { method: 'POST', body: { ...rule, store_slug: store || undefined } });
      setEditing(null);
      load();
    } catch (err) {
      onError(err.message || 'Save failed');
    }
  }
  return (
    <section className="cs-store">
      <header className="cs-store-head">
        <div><h2>Playbook</h2><p className="cs-dim">The rules every draft follows. Edit for one store to override just that store.</p></div>
        <label className="cs-field"><span>For</span>
          <select value={store} onChange={(event) => setStore(event.target.value)}>
            <option value="">All stores</option>
            {stores.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.display_name || s.store_slug}</option>)}
          </select>
        </label>
      </header>
      {editing ? (
        <div className="cs-macro-edit">
          <label className="cs-field"><span>Title</span><input type="text" value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} /></label>
          <label className="cs-field cs-field-wide"><span>Rule</span><textarea rows={10} value={editing.body} onChange={(event) => setEditing({ ...editing, body: event.target.value })} /></label>
          <div className="cs-actions">
            <button type="button" className="spy2-primary" onClick={() => save(editing)}>Save</button>
            <button type="button" className="spy2-text" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </div>
      ) : (
        <>
          <ul className="cs-macro-list">
            {(rules || []).map((rule) => (
              <li key={rule.id}>
                <div className="cs-macro-row">
                  <button type="button" className="ads-clear" onClick={() => setEditing({ id: rule.id, title: rule.title, body: rule.body })}>{rule.title}{rule.store_slug ? ' · this store' : ''}</button>
                  <label className="cs-kill"><input type="checkbox" checked={Boolean(rule.enabled)} onChange={(event) => save({ id: rule.id, enabled: event.target.checked })} /> On</label>
                </div>
              </li>
            ))}
          </ul>
          <div className="cs-actions"><button type="button" className="spy2-text" onClick={() => setEditing({ title: '', body: '' })}>Add rule</button></div>
        </>
      )}
    </section>
  );
}

// R99: who changed what, with one-click undo.
function ChangeLog({ onError, onUndone }) {
  const [changes, setChanges] = useState(null);
  const load = () => api('/api/cs/changes?limit=30').then((body) => setChanges(body.changes)).catch(() => {});
  useEffect(() => { load(); }, []);
  async function undo(id) {
    try {
      await api(`/api/cs/changes/${id}/undo`, { method: 'POST', body: {} });
      load();
      onUndone();
    } catch (err) {
      onError(err.message || 'Undo failed');
    }
  }
  if (!changes?.length) return null;
  const short = (v) => (v === null || v === undefined || v === '' ? '—' : String(v).slice(0, 60));
  return (
    <section className="cs-store">
      <header className="cs-store-head"><div><h2>Change log</h2><p className="cs-dim">Every settings and playbook change, from the desk or the CS manager bot.</p></div></header>
      <table className="cs-sendas">
        <thead><tr><th>When</th><th>Who</th><th>What</th><th>From → to</th><th /></tr></thead>
        <tbody>
          {changes.map((c) => (
            <tr key={c.id}>
              <td>{String(c.created_at).slice(0, 16).replace('T', ' ')}</td>
              <td>{c.actor || '—'}{c.source === 'mcp' ? ' (bot)' : ''}</td>
              <td>{c.entity === 'store' ? `${c.entity_key} · ` : c.entity === 'rule' ? 'playbook · ' : ''}{c.field}</td>
              <td>{short(c.old_value)} → {short(c.new_value)}</td>
              <td>{c.undone_at || c.undo_of ? <span className="cs-dim">{c.undo_of ? 'undo' : 'undone'}</span> : <button type="button" className="ads-clear" onClick={() => undo(c.id)}>Undo</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
